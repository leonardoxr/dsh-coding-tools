import { extname, isAbsolute, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { CodeReadConfig, LspConfig, LspServerConfig } from '../config.js'
import type { EditDiagnostics } from '../edit/edit-ranges-tool.js'
import { digestBytes, readStableFile } from '../edit/text-document.js'
import { assertInput, fail } from '../errors.js'
import { ownerId, resolveWorkspaceFile, type WorkspaceTarget } from '../services/workspace-authority.js'
import { LanguageServer, type DiagnosticSnapshot, type SyncedDocument } from './language-server.js'

export interface LspItem {
  file: string
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
  name?: string
  kind?: string
  detail?: string
  message?: string
  severity?: string
  code?: string
  source?: string
}

interface LspPosition { line?: unknown; character?: unknown }
interface LspRange { start?: LspPosition; end?: LspPosition }
interface LspLocation { uri?: unknown; range?: LspRange; targetUri?: unknown; targetSelectionRange?: LspRange }
interface LspSymbol { name?: unknown; kind?: unknown; detail?: unknown; range?: LspRange; selectionRange?: LspRange; location?: LspLocation; children?: unknown }
interface LspDiagnostic { range?: LspRange; message?: unknown; severity?: unknown; code?: unknown; source?: unknown }

const severityNames: Record<number, string> = { 1: 'error', 2: 'warning', 3: 'information', 4: 'hint' }

function validPosition(value: LspPosition | undefined): value is { line: number; character: number } {
  return value !== undefined
    && typeof value.line === 'number' && Number.isSafeInteger(value.line) && value.line >= 0
    && typeof value.character === 'number' && Number.isSafeInteger(value.character) && value.character >= 0
}

function validRange(value: LspRange | undefined): value is { start: { line: number; character: number }; end: { line: number; character: number } } {
  return value !== undefined && validPosition(value.start) && validPosition(value.end)
}

function displayPath(ctx: Context, root: FsTarget, target: FsTarget): string {
  const value = relative(ctx.fs.processPath(root), ctx.fs.processPath(target)).replaceAll('\\', '/')
  return value === '' ? '.' : value
}

function rangeItem(file: string, range: { start: { line: number; character: number }; end: { line: number; character: number } }): LspItem {
  return {
    file,
    startLine: range.start.line + 1,
    startColumn: range.start.character + 1,
    endLine: range.end.line + 1,
    endColumn: range.end.character + 1,
  }
}

export class LspManager {
  private readonly servers = new Map<string, LanguageServer>()
  private readonly starting = new Map<string, Promise<LanguageServer>>()
  private readonly disposals = new Set<Promise<void>>()
  private readonly disposalErrors: unknown[] = []
  private readonly failedDisposals = new Set<LanguageServer>()
  private readonly lifecycle = new AbortController()
  private disposed = false
  private disposePromise: Promise<void> | undefined

  constructor(
    private readonly ctx: Context,
    private readonly config: LspConfig,
    private readonly readConfig: CodeReadConfig,
    private readonly approvalRequired = true,
  ) {}

  selectProfile(file: string | undefined, explicit: string | undefined): { name: string; config: LspServerConfig } {
    if (explicit !== undefined) {
      const config = this.config.servers[explicit]
      if (config === undefined) fail(`unknown LSP profile: ${explicit}`, 'CODING_INVALID_INPUT')
      if (!isAbsolute(config.command)) fail(`LSP profile ${explicit} command must be absolute`, 'CODING_INVALID_INPUT')
      return { name: explicit, config }
    }
    if (file === undefined) fail('workspace LSP queries without a file require profile', 'CODING_INVALID_INPUT')
    const extension = extname(file).toLowerCase()
    const matches = Object.entries(this.config.servers)
      .filter(([, config]) => config.extensions.length === 0 || config.extensions.map(item => item.toLowerCase()).includes(extension))
      .sort(([a], [b]) => a.localeCompare(b))
    if (matches.length === 0) fail(`no configured LSP profile supports ${extension || '(no extension)'}`, 'CODING_UNSUPPORTED')
    if (matches.length > 1) fail(`multiple LSP profiles support ${extension}; pass profile explicitly`, 'CODING_INVALID_INPUT')
    const [name, config] = matches[0] as [string, LspServerConfig]
    if (!isAbsolute(config.command)) fail(`LSP profile ${name} command must be absolute`, 'CODING_INVALID_INPUT')
    return { name, config }
  }

  async serverFor(exec: ToolRunContext, resolved: WorkspaceTarget, profile: string, serverConfig: LspServerConfig): Promise<LanguageServer> {
    if (this.disposed) fail('LSP manager is disposed', 'CODING_CANCELLED')
    const key = this.key(ownerId(exec), resolved.root, profile)
    const existing = this.servers.get(key)
    if (existing !== undefined && existing.failed === undefined) return existing
    const inFlight = this.starting.get(key)
    if (inFlight !== undefined) return inFlight
    if (this.servers.size + this.starting.size >= this.config.maxProjects) {
      fail('LSP project capacity reached; wait for an idle server to stop', 'CODING_LIMIT_EXCEEDED')
    }
    const promise = this.startServer(key, exec, resolved.root, profile, serverConfig)
    this.starting.set(key, promise)
    try {
      return await promise
    } finally {
      this.starting.delete(key)
    }
  }

  async syncResolved(server: LanguageServer, exec: ToolRunContext, resolved: WorkspaceTarget): Promise<{ synced: SyncedDocument; text: string; totalLines: number }> {
    const stable = await readStableFile(this.ctx, exec, resolved.target, this.readConfig.maxBytes, resolved.info)
    const synced = await server.syncDocument({ target: resolved.target, text: stable.document.body, digest: stable.version })
    return { synced, text: stable.document.body, totalLines: stable.document.lines.length }
  }

  async locationItems(root: FsTarget, value: unknown): Promise<{ items: LspItem[]; skipped: number }> {
    const values = value === null || value === undefined ? [] : Array.isArray(value) ? value : [value]
    const items: LspItem[] = []
    let skipped = 0
    for (const raw of values) {
      if (items.length >= this.config.maxItems) { skipped += 1; break }
      const location = raw as LspLocation
      const uri = typeof location.targetUri === 'string' ? location.targetUri : location.uri
      const range = location.targetSelectionRange ?? location.range
      if (typeof uri !== 'string' || !validRange(range)) { skipped += 1; continue }
      const target = await this.targetFromUri(root, uri)
      if (target === undefined) { skipped += 1; continue }
      items.push(rangeItem(displayPath(this.ctx, root, target), range))
    }
    return { items, skipped }
  }

  async symbolItems(root: FsTarget, currentFile: string, value: unknown): Promise<{ items: LspItem[]; skipped: number }> {
    const queue = value === null || value === undefined ? [] : Array.isArray(value) ? value.slice() : [value]
    const items: LspItem[] = []
    let skipped = 0
    while (queue.length > 0 && items.length < this.config.maxItems) {
      const raw = queue.shift() as LspSymbol | undefined
      if (raw === undefined) continue
      if (Array.isArray(raw.children)) queue.push(...raw.children)
      const name = typeof raw.name === 'string' ? raw.name : undefined
      const range = raw.selectionRange ?? raw.range ?? raw.location?.range
      let file = currentFile
      if (typeof raw.location?.uri === 'string') {
        const target = await this.targetFromUri(root, raw.location.uri)
        if (target === undefined) { skipped += 1; continue }
        file = displayPath(this.ctx, root, target)
      }
      if (name === undefined || !validRange(range)) { skipped += 1; continue }
      items.push({
        ...rangeItem(file, range),
        name: name.slice(0, 1_024),
        ...(typeof raw.kind === 'number' ? { kind: String(raw.kind) } : {}),
        ...(typeof raw.detail === 'string' ? { detail: raw.detail.slice(0, 4_096) } : {}),
      })
    }
    return { items, skipped }
  }

  diagnosticItems(file: string, snapshot: DiagnosticSnapshot | undefined): LspItem[] {
    if (snapshot === undefined) return []
    const unique = new Map<string, LspItem>()
    for (const raw of snapshot.diagnostics) {
      if (unique.size >= this.config.maxDiagnostics) break
      const diagnostic = raw as LspDiagnostic
      if (!validRange(diagnostic.range) || typeof diagnostic.message !== 'string') continue
      const severity = typeof diagnostic.severity === 'number' ? severityNames[diagnostic.severity] ?? String(diagnostic.severity) : undefined
      const item: LspItem = {
        ...rangeItem(file, diagnostic.range),
        message: diagnostic.message.slice(0, 4_096),
        ...(severity === undefined ? {} : { severity }),
        ...(typeof diagnostic.code === 'string' || typeof diagnostic.code === 'number' ? { code: String(diagnostic.code).slice(0, 256) } : {}),
        ...(typeof diagnostic.source === 'string' ? { source: diagnostic.source.slice(0, 256) } : {}),
      }
      const key = JSON.stringify(item)
      if (!unique.has(key)) unique.set(key, item)
    }
    const priority: Record<string, number> = { error: 0, warning: 1, information: 2, hint: 3 }
    return [...unique.values()].sort((a, b) =>
      (priority[a.severity ?? ''] ?? 4) - (priority[b.severity ?? ''] ?? 4)
      || a.startLine - b.startLine
      || a.startColumn - b.startColumn
      || (a.message ?? '').localeCompare(b.message ?? ''))
  }

  hoverText(value: unknown): string | undefined {
    if (value === null || value === undefined || typeof value !== 'object') return undefined
    const contents = (value as { contents?: unknown }).contents
    const pieces = (Array.isArray(contents) ? contents : [contents]).flatMap(item => {
      if (typeof item === 'string') return [item]
      if (typeof item === 'object' && item !== null && typeof (item as { value?: unknown }).value === 'string') {
        return [(item as { value: string }).value]
      }
      return []
    })
    const text = pieces.join('\n\n').trim()
    return text === '' ? undefined : text.slice(0, 16_384)
  }

  async diagnosticsAfterWrite(input: { file: string; text: string; exec: ToolRunContext }): Promise<EditDiagnostics | undefined> {
    let resolved
    try {
      resolved = await resolveWorkspaceFile(this.ctx, input.exec, input.file)
    } catch {
      return undefined
    }
    let selected
    try {
      selected = this.selectProfile(input.file, undefined)
    } catch {
      return undefined
    }
    const key = this.key(ownerId(input.exec), resolved.root, selected.name)
    const server = this.servers.get(key)
    if (server === undefined || server.failed !== undefined) return undefined
    const body = input.text.startsWith('\uFEFF') ? input.text.slice(1) : input.text
    const synced = await server.syncDocument({ target: resolved.target, text: body, digest: digestBytes(Buffer.from(input.text, 'utf8')) })
    const freshSnapshot = await server.waitForDiagnostics(synced.uri, synced.version, synced.sequenceBeforeSync, this.config.inlineDiagnosticsWaitMs)
    const diagnostics = this.diagnosticItems(input.file, freshSnapshot)
    return {
      available: freshSnapshot !== undefined,
      complete: freshSnapshot !== undefined && !freshSnapshot.truncated,
      ...(freshSnapshot === undefined ? { reason: 'fresh versioned diagnostics were not published before the bounded wait expired' } : {}),
      total: diagnostics.length,
      errors: diagnostics.filter(item => item.severity === 'error').length,
      warnings: diagnostics.filter(item => item.severity === 'warning').length,
      fresh: freshSnapshot !== undefined,
    }
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeInternal()
    return this.disposePromise
  }

  private async disposeInternal(): Promise<void> {
    this.disposed = true
    this.lifecycle.abort()
    const errors: unknown[] = []
    const starts = await Promise.allSettled([...this.starting.values()])
    for (const result of starts) {
      if (result.status === 'rejected' && /quiesce|cleanup failed/iu.test(String(result.reason))) errors.push(result.reason)
    }
    const servers = [...this.servers.entries()]
    for (const server of this.failedDisposals) {
      if (!servers.some(([, value]) => value === server)) servers.push([`failed:${servers.length}`, server])
    }
    const serverResults = await Promise.allSettled(servers.map(([, server]) => server.dispose()))
    for (let index = 0; index < serverResults.length; index += 1) {
      const result = serverResults[index]!
      if (result.status === 'fulfilled') {
        this.servers.delete(servers[index]![0])
        this.failedDisposals.delete(servers[index]![1])
      } else {
        this.failedDisposals.add(servers[index]![1])
        errors.push(result.reason)
      }
    }
    const scheduled = await Promise.allSettled([...this.disposals])
    for (const result of scheduled) if (result.status === 'rejected') errors.push(result.reason)
    errors.push(...this.disposalErrors)
    if (errors.length > 0) throw new AggregateError([...new Set(errors)], 'LSP process cleanup failed')
  }

  private async startServer(key: string, exec: ToolRunContext, root: FsTarget, profile: string, serverConfig: LspServerConfig): Promise<LanguageServer> {
    const server = await LanguageServer.start({
      ctx: this.ctx, exec, profile, root, serverConfig, config: this.config,
      approvalRequired: this.approvalRequired,
      lifecycleSignal: this.lifecycle.signal,
      onIdle: value => this.scheduleDisposal(value),
      onFatal: value => this.scheduleDisposal(value),
    })
    if (this.disposed) {
      await server.dispose()
      fail('LSP manager was disposed during startup', 'CODING_CANCELLED')
    }
    this.servers.set(key, server)
    return server
  }

  private scheduleDisposal(server: LanguageServer): void {
    const disposal = this.removeAndDispose(server)
    this.disposals.add(disposal)
    void disposal.catch(error => { this.failedDisposals.add(server); this.disposalErrors.push(error) }).finally(() => this.disposals.delete(disposal))
  }

  private async removeAndDispose(server: LanguageServer): Promise<void> {
    for (const [key, value] of this.servers) if (value === server) this.servers.delete(key)
    await server.dispose()
  }

  private key(owner: string, root: FsTarget, profile: string): string {
    return `${owner}\0${String(root.targetKey)}\0${profile}`
  }

  private async targetFromUri(root: FsTarget, uri: string): Promise<FsTarget | undefined> {
    let path
    try {
      path = fileURLToPath(uri)
    } catch {
      return undefined
    }
    try {
      const target = await this.ctx.fs.resolve(path, { cwd: this.ctx.fs.processPath(root) })
      if (!this.ctx.fs.contains(root, target)) return undefined
      return target
    } catch {
      return undefined
    }
  }
}
