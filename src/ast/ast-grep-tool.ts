import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { defineTool, type JsonValue } from '@deepseek-ai/dsh-tools'
import type { AstConfig } from '../config.js'
import { assertInput, CodingToolError, fail, throwIfAborted } from '../errors.js'
import { CursorStore } from '../pagination/cursor-store.js'
import { capUtf8 } from '../render.js'
import { approveReadOnlyProcess } from '../services/process-authority.js'
import { directToolExecution, type ToolExecutionScope, type ToolLifecycleSink } from '../services/tool-generation.js'
import { ownerId, resolveWorkspaceFile } from '../services/workspace-authority.js'
import { readStableFile } from '../edit/text-document.js'

interface AstMatch {
  file: string
  startLine: number
  endLine: number
  preview: string
  captures: Record<string, JsonValue>
}

interface AstMetadata {
  filesSearched: number
  totalMatches?: number
  parseErrors: Array<{ file: string; summary: string }>
  coverageIncomplete: boolean
  limitReasons: string[]
}

interface AstJsonMatch {
  text?: unknown
  lines?: unknown
  file?: unknown
  range?: { start?: { line?: unknown }; end?: { line?: unknown } }
  metaVariables?: {
    single?: Record<string, { text?: unknown }>
    multi?: Record<string, Array<{ text?: unknown }>>
    transformed?: Record<string, unknown>
  }
}

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key))
  assertInput(unknown.length === 0, `unknown ast_grep argument(s): ${unknown.join(', ')}`)
}

function queryKey(input: { pattern: string; paths: readonly string[]; language?: string; strictness: string }): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('base64url')
}

function capped(value: string, max = 2_048): string {
  return value.length <= max ? value : value.slice(0, max - 1) + '…'
}

function platformPackage(): string {
  if (process.platform === 'win32' && process.arch === 'x64') return '@ast-grep/cli-win32-x64-msvc'
  if (process.platform === 'win32' && process.arch === 'arm64') return '@ast-grep/cli-win32-arm64-msvc'
  if (process.platform === 'win32' && process.arch === 'ia32') return '@ast-grep/cli-win32-ia32-msvc'
  if (process.platform === 'darwin' && process.arch === 'x64') return '@ast-grep/cli-darwin-x64'
  if (process.platform === 'darwin' && process.arch === 'arm64') return '@ast-grep/cli-darwin-arm64'
  if (process.platform === 'linux' && process.arch === 'x64') return '@ast-grep/cli-linux-x64-gnu'
  if (process.platform === 'linux' && process.arch === 'arm64') return '@ast-grep/cli-linux-arm64-gnu'
  fail(`no pinned ast-grep binary is available for ${process.platform}/${process.arch}`, 'CODING_UNSUPPORTED')
}

function bundledExecutable(): string {
  try {
    const localRequire = createRequire(import.meta.url)
    const cliPackage = localRequire.resolve('@ast-grep/cli/package.json')
    const cliRequire = createRequire(cliPackage)
    const nativePackage = cliRequire.resolve(`${platformPackage()}/package.json`)
    return join(dirname(nativePackage), process.platform === 'win32' ? 'ast-grep.exe' : 'ast-grep')
  } catch (cause) {
    throw new CodingToolError('pinned ast-grep native binary is unavailable; reinstall with optional dependencies enabled', 'CODING_UNSUPPORTED', { cause })
  }
}

function parseCaptures(value: AstJsonMatch['metaVariables']): Record<string, JsonValue> {
  const captures: Record<string, JsonValue> = {}
  for (const [name, capture] of Object.entries(value?.single ?? {})) {
    if (Object.keys(captures).length >= 64) break
    if (typeof capture.text === 'string') captures[name] = capped(capture.text, 1_024)
  }
  for (const [name, values] of Object.entries(value?.multi ?? {})) {
    if (Object.keys(captures).length >= 64) break
    captures[name] = capped(values.flatMap(item => typeof item.text === 'string' ? [item.text] : []).join('\n'), 1_024)
  }
  for (const [name, transformed] of Object.entries(value?.transformed ?? {})) {
    if (Object.keys(captures).length >= 64) break
    if (typeof transformed === 'string') captures[name] = capped(transformed, 1_024)
  }
  return captures
}

function parseMatch(line: string, file: string): AstMatch {
  let value: AstJsonMatch
  try {
    value = JSON.parse(line) as AstJsonMatch
  } catch (cause) {
    throw new CodingToolError('ast-grep emitted malformed JSON', 'CODING_PROCESS_FAILED', { cause })
  }
  assertInput(typeof value.file === 'string', 'ast-grep match omitted file')
  assertInput(value.file === 'STDIN' || value.file === '<stdin>' || value.file === '-', 'ast-grep reported an unexpected stdin source')
  const start = value.range?.start?.line
  const end = value.range?.end?.line
  assertInput(typeof start === 'number' && Number.isSafeInteger(start) && start >= 0, 'ast-grep match has invalid start line')
  assertInput(typeof end === 'number' && Number.isSafeInteger(end) && end >= start, 'ast-grep match has invalid end line')
  const preview = typeof value.lines === 'string' ? value.lines : typeof value.text === 'string' ? value.text : ''
  return {
    file,
    startLine: start + 1,
    endLine: end + 1,
    preview: capped(preview),
    captures: parseCaptures(value.metaVariables),
  }
}

function boundedRender(value: { matches: AstMatch[]; filesSearched: number; totalMatches?: number | undefined; nextCursor?: string | undefined; coverageIncomplete: boolean; limitReasons: string[] }, maxBytes: number): string {
  let text = `ast_grep: ${value.matches.length} match(es) from ${value.filesSearched} file(s)${value.totalMatches === undefined ? '' : `; total ${value.totalMatches}`}
`
  for (const match of value.matches) {
    const next = `${match.file}:${match.startLine}-${match.endLine}: ${match.preview.replace(/\s+/gu, ' ').trim()}
`
    if (Buffer.byteLength(text + next, 'utf8') > maxBytes) break
    text += next
  }
  if (value.nextCursor !== undefined) text += `nextCursor: ${value.nextCursor}
`
  if (value.coverageIncomplete) text += `coverage incomplete: ${value.limitReasons.join(', ') || 'parse errors'}
`
  return capUtf8(text.trimEnd(), maxBytes)
}

export async function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason ?? new Error('operation aborted')
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('operation aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export async function terminateAndConfirm(handle: SubprocessHandle): Promise<boolean> {
  handle.terminate()
  let exited = await handle.waitForExit(AbortSignal.timeout(3_000))
  if (!exited) {
    handle.terminate()
    exited = await handle.waitForExit(AbortSignal.timeout(2_000))
  }
  return exited
}

export function applyAstGrepTool(
  ctx: Context,
  config: AstConfig,
  inlineMaxBytes: number,
  cursorTtlMs: number,
  maxCursors: number,
  approvalRequired = true,
  execution: ToolExecutionScope = directToolExecution,
  mount?: ToolLifecycleSink,
): () => Promise<void> {
  const cursors = new CursorStore<AstMatch, AstMetadata>(cursorTtlMs, maxCursors, Math.min(config.maxOutputBytes * 4, 64 * 1024 * 1024), config.maxTotalMatches)
  const lifecycle = new AbortController()
  const active = new Set<ReturnType<typeof ctx.subprocess.spawn>>()
  const disposeRegistration = ctx.effect(() => ctx.tools.register(defineTool({
    name: 'ast_grep',
    description: `Search one exact workspace file snapshot with pinned ast-grep over stdin under ${approvalRequired ? 'one-shot approval and ' : ''}read-only confinement. Directory scans fail closed until DSH exposes atomic read confinement.`,
    parameters: {
      pattern: { type: 'string', required: true },
      paths: { type: 'array', required: true, items: { type: 'string' }, description: 'Exactly one regular workspace file; symlinks and directories are rejected.' },
      language: { type: 'string', required: true, description: 'ast-grep language for the stdin snapshot.' },
      limit: { type: 'integer', description: `Page size up to ${config.maxMatchesPerPage}.` },
      cursor: { type: 'string', description: 'Owner-scoped continuation from an identical query.' },
      strictness: { type: 'string', enum: ['smart', 'ast', 'relaxed'], default: 'smart' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, properties: {
          matches: {
            type: 'array', required: true, items: {
              type: 'object', additionalProperties: false, properties: {
                file: { type: 'string', required: true },
                startLine: { type: 'integer', required: true },
                endLine: { type: 'integer', required: true },
                preview: { type: 'string', required: true },
                captures: { type: 'object', required: true, properties: {}, additionalProperties: true },
              },
            },
          },
          filesSearched: { type: 'integer', required: true },
          totalMatches: { type: 'integer' },
          parseErrors: {
            type: 'array', required: true, items: {
              type: 'object', additionalProperties: false, properties: {
                file: { type: 'string', required: true },
                summary: { type: 'string', required: true },
              },
            },
          },
          nextCursor: { type: 'string' },
          coverageIncomplete: { type: 'boolean', required: true },
          limitReasons: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: boundedRender(value, inlineMaxBytes) }],
    },
    execute(args, exec) {
      return execution.run(exec, async exec => {
      assertKnownKeys(args as Record<string, unknown>, ['pattern', 'paths', 'language', 'limit', 'cursor', 'strictness'])
      assertInput(args.pattern.length > 0 && Buffer.byteLength(args.pattern, 'utf8') <= 16_384, 'pattern must be 1-16384 UTF-8 bytes')
      const paths = args.paths
      assertInput(paths.length === 1, 'secure ast_grep mode requires exactly one explicit regular file')
      assertInput(args.language.trim().length > 0 && args.language.length <= 64, 'language must be 1-64 characters')
      const strictness = args.strictness ?? 'smart'
      const limit = args.limit ?? config.maxMatchesPerPage
      assertInput(Number.isSafeInteger(limit) && limit >= 1 && limit <= config.maxMatchesPerPage, `limit must be 1-${config.maxMatchesPerPage}`)
      const query = queryKey({ pattern: args.pattern, paths, ...(args.language === undefined ? {} : { language: args.language }), strictness })
      const owner = ownerId(exec)
      if (args.cursor !== undefined) {
        const page = cursors.nextPage(owner, query, args.cursor, limit)
        return { matches: page.items, ...page.metadata, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) }
      }

      const resolved = await resolveWorkspaceFile(ctx, exec, paths[0]!)
      if ((resolved.info.size ?? 0) > config.maxFileBytes) fail('ast_grep file exceeds maxFileBytes', 'CODING_LIMIT_EXCEEDED')
      const stable = await readStableFile(ctx, exec, resolved.target, config.maxFileBytes, resolved.info)
      const metadataBase = {
        filesSearched: 1,
        parseErrors: [] as Array<{ file: string; summary: string }>,
        limitReasons: [] as string[],
      }
      const executable = config.executable === '' ? bundledExecutable() : config.executable
      if (!isAbsolute(executable)) fail('ast.executable must be an absolute operator-configured path', 'CODING_INVALID_INPUT')
      const processArgs = [
        'run', '--stdin', '--pattern', args.pattern, '--strictness', strictness, '--json=stream', '--color', 'never', '--threads', '1',
        '--lang', args.language,
      ]
      const workspacePath = ctx.fs.processPath(resolved.root)
      const plan = await approveReadOnlyProcess(ctx, exec, {
        toolName: 'ast_grep',
        executable,
        args: processArgs,
        cwd: workspacePath,
        env: { NO_COLOR: '1', TERM: 'dumb' },
        reason: `Search the provider-read immutable snapshot of ${resolved.displayPath} (${stable.bytes.byteLength} bytes) with pinned structural pattern matching.`,
        timeoutMs: config.timeoutMs,
        maxOutputBytes: config.maxOutputBytes,
        approvalRequired,
      })
      const timeoutSignal = AbortSignal.timeout(plan.timeoutMs)
      const signal = AbortSignal.any([exec.signal, timeoutSignal, lifecycle.signal])
      throwIfAborted(signal)
      const handle = ctx.subprocess.spawn({
        argv: plan.argv,
        cwd: plan.cwd,
        env: { ...plan.env },
        stdio: {
          stdin: 'pipe',
          stdout: { maxBytes: plan.maxOutputBytes },
          stderr: { maxBytes: Math.min(plan.maxOutputBytes, 65_536) },
        },
        graceMs: 2_000,
        signal,
      })
      active.add(handle)
      let outcome
      try {
        if (handle.stdin === undefined) fail('ast-grep subprocess did not expose stdin', 'CODING_PROCESS_FAILED')
        await withAbort(new Promise<void>((resolve, reject) => {
          const stdin = handle.stdin!
          const onError = (error: Error) => reject(error)
          stdin.once('error', onError)
          stdin.end(stable.document.body, () => {
            stdin.off('error', onError)
            resolve()
          })
        }), signal)
        outcome = await withAbort(handle.done, signal)
        active.delete(handle)
      } catch (cause) {
        const exited = await terminateAndConfirm(handle)
        if (exited) active.delete(handle)
        if (!exited) throw new CodingToolError('ast-grep process tree did not quiesce after forced termination', 'CODING_PROCESS_FAILED', { cause })
        if (timeoutSignal.aborted && !exec.signal.aborted && !lifecycle.signal.aborted) {
          fail(`ast-grep exceeded ${plan.timeoutMs} ms`, 'CODING_LIMIT_EXCEEDED')
        }
        if (exec.signal.aborted || lifecycle.signal.aborted) fail('ast_grep cancelled', 'CODING_CANCELLED')
        throw new CodingToolError('ast-grep failed to execute', 'CODING_PROCESS_FAILED', { cause })
      }
      if (timeoutSignal.aborted && !exec.signal.aborted) fail(`ast-grep exceeded ${plan.timeoutMs} ms`, 'CODING_LIMIT_EXCEEDED')
      if (exec.signal.aborted) fail('ast_grep cancelled', 'CODING_CANCELLED')
      const stdout = handle.collected.stdout?.readFrom(0)
      const stderr = handle.collected.stderr?.readFrom(0)
      if (stdout === undefined || stderr === undefined) fail('ast-grep output collectors unavailable', 'CODING_INTERNAL')
      if (stdout.lossy || stderr.lossy) fail('ast-grep exceeded the configured output budget', 'CODING_LIMIT_EXCEEDED')
      const stderrLines = stderr.text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
      if (outcome.exitCode !== 0 && outcome.exitCode !== 1) {
        fail(`ast-grep failed (exit ${String(outcome.exitCode)}): ${capped(stderrLines.join(' | '), 4_096)}`, 'CODING_PROCESS_FAILED')
      }
      const matches: AstMatch[] = []
      const limitReasons = metadataBase.limitReasons
      for (const line of stdout.text.split(/\r?\n/u)) {
        if (line.trim() === '') continue
        if (matches.length >= config.maxTotalMatches) {
          if (!limitReasons.includes('max_total_matches')) limitReasons.push('max_total_matches')
          break
        }
        matches.push(parseMatch(line, resolved.displayPath))
      }
      matches.sort((a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine || a.endLine - b.endLine || a.preview.localeCompare(b.preview))
      const parseErrors = [
        ...metadataBase.parseErrors,
        ...stderrLines.slice(0, Math.max(0, config.maxParseErrors - metadataBase.parseErrors.length)).map(summary => ({ file: '', summary: capped(summary, 1_024) })),
      ]
      const coverageIncomplete = limitReasons.length > 0 || parseErrors.length > 0
      const metadata: AstMetadata = {
        filesSearched: 1,
        ...(coverageIncomplete ? {} : { totalMatches: matches.length }),
        parseErrors,
        coverageIncomplete,
        limitReasons,
      }
      const page = cursors.firstPage(owner, query, matches, metadata, limit)
      return { matches: page.items, ...page.metadata, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) }
      })
    },
  })), 'dsh-coding-tools.tool.ast-grep')
  const disposeResources = async () => {
    cursors.clear()
    lifecycle.abort()
    const handles = [...active]
    for (const handle of handles) handle.terminate()
    const results = await Promise.all(handles.map(async handle => ({ handle, exited: await terminateAndConfirm(handle) })))
    for (const result of results) if (result.exited) active.delete(result.handle)
    const failed = results.filter(result => !result.exited)
    if (failed.length > 0) throw new AggregateError(failed.map(() => new Error('ast-grep process did not exit')), 'ast-grep process cleanup failed')
  }
  mount?.registration(disposeRegistration)
  mount?.resource(disposeResources)
  return async () => {
    await disposeRegistration()
    await disposeResources()
  }
}
