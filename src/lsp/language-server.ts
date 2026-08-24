import type { Context } from '@deepseek-ai/cordis'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { LspConfig, LspServerConfig } from '../config.js'
import { CodingToolError, fail } from '../errors.js'
import { approveReadOnlyProcess } from '../services/process-authority.js'
import { JsonRpcConnection } from './json-rpc.js'

export async function terminateLanguageServerHandle(handle: SubprocessHandle): Promise<boolean> {
  handle.terminate()
  let exited = await handle.waitForExit(AbortSignal.timeout(3_000))
  if (!exited) {
    handle.terminate()
    exited = await handle.waitForExit(AbortSignal.timeout(2_000))
  }
  return exited
}

interface OpenDocument {
  uri: string
  languageId: string
  version: number
  digest: string
  bytes: number
}

export interface DiagnosticSnapshot {
  uri: string
  version: number
  sequence: number
  versioned: boolean
  diagnostics: unknown[]
  bytes: number
  truncated: boolean
  totalDiagnostics: number
  duplicateDiagnosticsRemoved: number
  itemLimitHit: boolean
  byteLimitHit: boolean
  serializationDrops: number
}

interface DiagnosticWaiter {
  minimumSequence: number
  expectedVersion: number
  resolve(value: DiagnosticSnapshot | undefined): void
  timer: ReturnType<typeof setTimeout>
}

export interface BoundedDiagnostics {
  diagnostics: unknown[]
  bytes: number
  truncated: boolean
  totalDiagnostics: number
  duplicateDiagnosticsRemoved: number
  itemLimitHit: boolean
  byteLimitHit: boolean
  serializationDrops: number
}

export function boundDiagnostics(values: unknown[], maxItems: number, maxBytes: number): BoundedDiagnostics {
  const serializable = new Map<string, unknown>()
  let duplicateDiagnosticsRemoved = 0
  let serializationDrops = 0
  for (const value of values) {
    let serialized: string | undefined
    try { serialized = JSON.stringify(value) } catch { serializationDrops += 1; continue }
    if (serialized === undefined) { serializationDrops += 1; continue }
    if (serializable.has(serialized)) duplicateDiagnosticsRemoved += 1
    else serializable.set(serialized, value)
  }
  const ordered = [...serializable.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  const diagnostics: unknown[] = []
  let bytes = 2
  let byteLimitHit = false
  for (const [serialized, value] of ordered.slice(0, maxItems)) {
    const addition = Buffer.byteLength(serialized, 'utf8') + (diagnostics.length === 0 ? 0 : 1)
    if (bytes + addition > maxBytes) { byteLimitHit = true; continue }
    diagnostics.push(value)
    bytes += addition
  }
  const itemLimitHit = ordered.length > maxItems
  const truncated = itemLimitHit || byteLimitHit || serializationDrops > 0
  return {
    diagnostics, bytes: Math.min(bytes, maxBytes), truncated, totalDiagnostics: ordered.length,
    duplicateDiagnosticsRemoved, itemLimitHit, byteLimitHit, serializationDrops,
  }
}

export function isFreshDiagnosticSnapshot(snapshot: DiagnosticSnapshot | undefined, expectedVersion: number, minimumSequence: number): snapshot is DiagnosticSnapshot {
  return snapshot?.versioned === true && snapshot.version === expectedVersion && snapshot.sequence > minimumSequence
}

export function readOnlyServerRequest(method: string, rootUri: string): unknown {
  switch (method) {
    case 'workspace/applyEdit':
      return { applied: false, failureReason: 'dsh-coding-tools LSP is read-only; use edit_ranges with exact-version safeguards' }
    case 'workspace/configuration':
      return []
    case 'workspace/workspaceFolders':
      return [{ uri: rootUri, name: 'workspace' }]
    case 'client/registerCapability':
    case 'client/unregisterCapability':
    case 'window/workDoneProgress/create':
    case 'workspace/codeLens/refresh':
    case 'workspace/semanticTokens/refresh':
    case 'workspace/inlayHint/refresh':
    case 'window/showMessageRequest':
      return null
    case 'window/showDocument':
      return { success: false }
    default:
      throw new Error(`unsupported server request: ${method}`)
  }
}

interface PublishDiagnostics {
  uri?: unknown
  version?: unknown
  diagnostics?: unknown
}

export interface SyncedDocument {
  uri: string
  version: number
  sequenceBeforeSync: number
  changed: boolean
}

export class LanguageServer {
  readonly profile: string
  readonly root: FsTarget
  readonly rootUri: string
  readonly workspacePath: string
  lastUsed = Date.now()

  private rpc!: JsonRpcConnection
  private readonly documents = new Map<string, OpenDocument>()
  private readonly diagnostics = new Map<string, DiagnosticSnapshot>()
  private readonly waiters = new Map<string, DiagnosticWaiter[]>()
  private diagnosticSequence = 0
  private documentBytes = 0
  private diagnosticBytes = 0
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private disposing = false
  private disposePromise: Promise<void> | undefined
  private fatalError: Error | undefined

  private constructor(
    private readonly ctx: Context,
    profile: string,
    root: FsTarget,
    private readonly serverConfig: LspServerConfig,
    private readonly config: LspConfig,
    private readonly handle: SubprocessHandle,
    private readonly onIdle: (server: LanguageServer) => void,
    private readonly onFatal: (server: LanguageServer, error: Error) => void,
  ) {
    this.profile = profile
    this.root = root
    this.rootUri = ctx.fs.fileUrl(root)
    this.workspacePath = ctx.fs.processPath(root)
  }

  static async start(input: {
    ctx: Context
    exec: ToolRunContext
    profile: string
    root: FsTarget
    serverConfig: LspServerConfig
    config: LspConfig
    approvalRequired: boolean
    allowWindowsPartialReadOnlyProcessConfinement: boolean
    lifecycleSignal: AbortSignal
    onIdle(server: LanguageServer): void
    onFatal(server: LanguageServer, error: Error): void
  }): Promise<LanguageServer> {
    const workspacePath = input.ctx.fs.processPath(input.root)
    const startupSignal = AbortSignal.any([input.exec.signal, input.lifecycleSignal])
    const plan = await approveReadOnlyProcess(input.ctx, input.exec, {
      toolName: 'lsp',
      executable: input.serverConfig.command,
      args: input.serverConfig.args,
      cwd: workspacePath,
      env: input.serverConfig.env,
      reason: `Start configured language server profile ${input.profile} for read-only semantic queries. Server-originated edits and command execution are rejected.`,
      timeoutMs: input.config.initializeTimeoutMs,
      timeoutLabel: 'Initialization timeout',
      lifetime: `persistent until ${input.config.idleTimeoutMs} ms idle timeout or plugin/session disposal`,
      signal: startupSignal,
      maxOutputBytes: input.config.maxFrameBytes,
      approvalRequired: input.approvalRequired,
      allowWindowsPartialReadOnlyProcessConfinement: input.allowWindowsPartialReadOnlyProcessConfinement,
    })
    const handle = input.ctx.subprocess.spawn({
      argv: plan.argv,
      cwd: plan.cwd,
      env: { ...plan.env },
      stdio: {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: { maxBytes: 65_536 },
      },
      graceMs: 2_000,
      signal: input.lifecycleSignal,
    })
    if (handle.stdin === undefined || handle.stdout === undefined) {
      const exited = await terminateLanguageServerHandle(handle)
      if (!exited) fail('language server process tree did not quiesce after missing protocol pipes', 'CODING_PROCESS_FAILED')
      fail('language server subprocess did not expose protocol pipes', 'CODING_PROCESS_FAILED')
    }
    const server = new LanguageServer(
      input.ctx, input.profile, input.root, input.serverConfig, input.config, handle, input.onIdle, input.onFatal,
    )
    server.rpc = new JsonRpcConnection(handle.stdin, handle.stdout, {
      maxHeaderBytes: 8_192,
      maxFrameBytes: input.config.maxFrameBytes,
      maxPendingRequests: input.config.maxPendingRequests,
      maxEventQueue: input.config.maxEventQueue,
      maxJsonDepth: 64,
      requestTimeoutMs: input.config.requestTimeoutMs,
    }, {
      onNotification: (method, params) => server.handleNotification(method, params),
      onRequest: (method, params) => server.handleServerRequest(method, params),
      onFatal: error => server.handleFatal(error),
    })
    void handle.done.then(outcome => {
      if (!server.disposing) {
        server.handleFatal(new CodingToolError(`language server exited unexpectedly (exit=${String(outcome.exitCode)}, signal=${String(outcome.signal)})`, 'CODING_PROCESS_FAILED'))
      }
    }).catch(error => server.handleFatal(error instanceof Error ? error : new Error(String(error))))
    try {
      await server.initialize(startupSignal)
      server.touch()
      return server
    } catch (error) {
      await server.dispose()
      throw error
    }
  }

  get failed(): Error | undefined {
    return this.fatalError
  }

  supportsExtension(extension: string): boolean {
    return this.serverConfig.extensions.length === 0 || this.serverConfig.extensions.includes(extension.toLowerCase())
  }

  async syncDocument(input: { target: FsTarget; text: string; digest: string }): Promise<SyncedDocument> {
    this.assertHealthy()
    this.touch()
    const uri = this.ctx.fs.fileUrl(input.target)
    const bytes = Buffer.byteLength(input.text, 'utf8')
    if (bytes > this.config.maxDocumentBytes) fail('LSP document exceeds the per-server retained-byte quota', 'CODING_LIMIT_EXCEEDED')
    const current = this.documents.get(uri)
    const sequenceBeforeSync = this.diagnosticSequence
    if (current === undefined) {
      await this.ensureDocumentCapacity(bytes, undefined, true)
      const document: OpenDocument = {
        uri, languageId: this.serverConfig.languageId, version: 1, digest: input.digest, bytes,
      }
      this.documents.set(uri, document)
      this.documentBytes += bytes
      try {
        await this.rpc.notify('textDocument/didOpen', {
          textDocument: { uri, languageId: document.languageId, version: document.version, text: input.text },
        })
      } catch (error) {
        this.documents.delete(uri)
        this.documentBytes -= bytes
        throw error
      }
      return { uri, version: document.version, sequenceBeforeSync, changed: true }
    }
    if (current.digest === input.digest) {
      this.documents.delete(uri)
      this.documents.set(uri, current)
      return { uri, version: current.version, sequenceBeforeSync, changed: false }
    }
    await this.ensureDocumentCapacity(bytes - current.bytes, uri, false)
    const previous = { ...current }
    current.version += 1
    current.digest = input.digest
    current.bytes = bytes
    try {
      await this.rpc.notify('textDocument/didChange', {
        textDocument: { uri, version: current.version },
        contentChanges: [{ text: input.text }],
      })
    } catch (error) {
      this.documents.set(uri, previous)
      throw error
    }
    this.documentBytes += bytes - previous.bytes
    this.documents.delete(uri)
    this.documents.set(uri, current)
    return { uri, version: current.version, sequenceBeforeSync, changed: true }
  }

  private async ensureDocumentCapacity(additionalBytes: number, preserveUri: string | undefined, adding: boolean): Promise<void> {
    while ((adding && this.documents.size >= this.config.maxOpenDocuments)
      || this.documentBytes + Math.max(0, additionalBytes) > this.config.maxDocumentBytes) {
      const oldest = [...this.documents.keys()].find(uri => uri !== preserveUri)
      if (oldest === undefined) fail('LSP document retention quota cannot accommodate the synchronized document', 'CODING_LIMIT_EXCEEDED')
      await this.closeDocument(oldest)
    }
  }

  private async closeDocument(uri: string): Promise<void> {
    const document = this.documents.get(uri)
    if (document === undefined) return
    await this.rpc.notify('textDocument/didClose', { textDocument: { uri } })
    this.documents.delete(uri)
    this.documentBytes = Math.max(0, this.documentBytes - document.bytes)
    this.deleteDiagnostics(uri)
    const waiters = this.waiters.get(uri) ?? []
    for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.resolve(undefined) }
    this.waiters.delete(uri)
  }

  request<T>(method: string, params: unknown, exec: ToolRunContext): Promise<T> {
    this.assertHealthy()
    this.touch()
    return this.rpc.request<T>(method, params, exec.signal)
  }

  async waitForDiagnostics(
    uri: string,
    expectedVersion: number,
    minimumSequence: number,
    timeoutMs: number,
  ): Promise<DiagnosticSnapshot | undefined> {
    const current = this.diagnostics.get(uri)
    if (isFreshDiagnosticSnapshot(current, expectedVersion, minimumSequence)) return current
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        const values = this.waiters.get(uri) ?? []
        this.waiters.set(uri, values.filter(waiter => waiter !== entry))
        resolve(undefined)
      }, timeoutMs)
      const entry: DiagnosticWaiter = { minimumSequence, expectedVersion, resolve, timer }
      const values = this.waiters.get(uri) ?? []
      values.push(entry)
      this.waiters.set(uri, values)
    })
  }

  currentDiagnostics(uri: string, version: number): DiagnosticSnapshot | undefined {
    const value = this.diagnostics.get(uri)
    return isFreshDiagnosticSnapshot(value, version, -1) ? value : undefined
  }

  latestDiagnostics(uri: string): DiagnosticSnapshot | undefined {
    return this.diagnostics.get(uri)
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeInternal()
    return this.disposePromise
  }

  private async disposeInternal(): Promise<void> {
    this.disposing = true
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    for (const values of this.waiters.values()) {
      for (const waiter of values) {
        clearTimeout(waiter.timer)
        waiter.resolve(undefined)
      }
    }
    this.waiters.clear()
    try {
      const signal = AbortSignal.timeout(2_000)
      await this.rpc.request('shutdown', null, signal, 2_000)
      await this.rpc.notify('exit', null)
    } catch {
      // Force termination below is the mandatory final cleanup tier.
    }
    await this.rpc.dispose('language server disposed')
    const exited = await terminateLanguageServerHandle(this.handle)
    if (!exited) fail('language server process tree did not quiesce after forced termination', 'CODING_PROCESS_FAILED')
    this.documents.clear()
    this.diagnostics.clear()
    this.documentBytes = 0
    this.diagnosticBytes = 0
  }

  private async initialize(signal: AbortSignal): Promise<void> {
    await this.rpc.request('initialize', {
      processId: null,
      clientInfo: { name: 'dsh-coding-tools', version: '0.1.5' },
      rootUri: this.rootUri,
      workspaceFolders: [{ uri: this.rootUri, name: 'workspace' }],
      initializationOptions: this.serverConfig.initializationOptions ?? null,
      capabilities: {
        workspace: {
          applyEdit: false,
          configuration: false,
          workspaceFolders: true,
          executeCommand: false,
        },
        textDocument: {
          synchronization: { dynamicRegistration: false, didSave: false },
          hover: { dynamicRegistration: false, contentFormat: ['markdown', 'plaintext'] },
          definition: { dynamicRegistration: false, linkSupport: true },
          references: { dynamicRegistration: false },
          documentSymbol: { dynamicRegistration: false, hierarchicalDocumentSymbolSupport: true },
          publishDiagnostics: { relatedInformation: true, versionSupport: true },
        },
      },
      trace: 'off',
    }, signal, this.config.initializeTimeoutMs)
    await this.rpc.notify('initialized', {})
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== 'textDocument/publishDiagnostics') return
    const value = params as PublishDiagnostics
    if (typeof value?.uri !== 'string' || !Array.isArray(value.diagnostics)) return
    const document = this.documents.get(value.uri)
    if (document === undefined) return
    const versioned = typeof value.version === 'number' && Number.isSafeInteger(value.version)
    const version = versioned ? value.version as number : document.version
    this.diagnosticSequence += 1
    const bounded = boundDiagnostics(value.diagnostics, this.config.maxDiagnostics, this.config.maxDiagnosticBytes)
    const snapshot: DiagnosticSnapshot = {
      uri: value.uri,
      version,
      sequence: this.diagnosticSequence,
      versioned,
      diagnostics: bounded.diagnostics,
      bytes: bounded.bytes,
      truncated: bounded.truncated,
      totalDiagnostics: bounded.totalDiagnostics,
      duplicateDiagnosticsRemoved: bounded.duplicateDiagnosticsRemoved,
      itemLimitHit: bounded.itemLimitHit,
      byteLimitHit: bounded.byteLimitHit,
      serializationDrops: bounded.serializationDrops,
    }
    this.deleteDiagnostics(value.uri)
    while (this.diagnostics.size >= this.config.maxEventQueue
      || this.diagnosticBytes + snapshot.bytes > this.config.maxDiagnosticBytes) {
      const oldest = this.diagnostics.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.deleteDiagnostics(oldest)
    }
    this.diagnostics.set(value.uri, snapshot)
    this.diagnosticBytes += snapshot.bytes
    const waiters = this.waiters.get(value.uri) ?? []
    const remaining: DiagnosticWaiter[] = []
    for (const waiter of waiters) {
      if (isFreshDiagnosticSnapshot(snapshot, waiter.expectedVersion, waiter.minimumSequence)) {
        clearTimeout(waiter.timer)
        waiter.resolve(snapshot)
      } else {
        remaining.push(waiter)
      }
    }
    if (remaining.length === 0) this.waiters.delete(value.uri)
    else this.waiters.set(value.uri, remaining)
  }

  private deleteDiagnostics(uri: string): void {
    const snapshot = this.diagnostics.get(uri)
    if (snapshot === undefined) return
    this.diagnostics.delete(uri)
    this.diagnosticBytes = Math.max(0, this.diagnosticBytes - snapshot.bytes)
  }

  private handleServerRequest(method: string, _params: unknown): unknown {
    return readOnlyServerRequest(method, this.rootUri)
  }

  private handleFatal(error: Error): void {
    if (this.disposing || this.fatalError !== undefined) return
    this.fatalError = error
    this.onFatal(this, error)
  }

  private assertHealthy(): void {
    if (this.fatalError !== undefined) throw this.fatalError
    if (this.disposing) fail('language server is shutting down', 'CODING_PROTOCOL_FAILED')
  }

  private touch(): void {
    this.lastUsed = Date.now()
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.onIdle(this), this.config.idleTimeoutMs)
  }
}
