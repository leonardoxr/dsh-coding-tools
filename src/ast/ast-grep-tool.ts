import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { defineTool, type JsonValue } from '@deepseek-ai/dsh-tools'
import type { AstConfig } from '../config.js'
import { assertInput, CodingToolError, fail, throwIfAborted } from '../errors.js'
import { CursorStore, type CursorPageBudget } from '../pagination/cursor-store.js'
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
  duplicateMatchesRemoved?: number
  invalidMatchesSkipped?: number
  matchesOmitted?: number
  parseErrorsOmitted?: number
  previewsTruncated?: number
  captureValuesTruncated?: number
  capturesOmitted?: number
  stdoutBytes: number
  stderrBytes: number
  maxOutputBytes: number
  maxParseErrors: number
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
  return capUtf8(value, max)
}

function processAssert(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message, 'CODING_PROCESS_FAILED')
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

interface ParsedCaptures { captures: Record<string, JsonValue>; truncatedValues: number; omitted: number }
interface ParsedAstMatch { match: AstMatch; previewTruncated: boolean; captureValuesTruncated: number; capturesOmitted: number }

function parseCaptures(value: AstJsonMatch['metaVariables']): ParsedCaptures {
  const values = new Map<string, string>()
  for (const [name, capture] of Object.entries(value?.single ?? {})) if (typeof capture.text === 'string') values.set(name, capture.text)
  for (const [name, captures] of Object.entries(value?.multi ?? {})) values.set(name, captures.flatMap(item => typeof item.text === 'string' ? [item.text] : []).join('\n'))
  for (const [name, transformed] of Object.entries(value?.transformed ?? {})) if (typeof transformed === 'string') values.set(name, transformed)
  const ordered = [...values.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  const retained = ordered.slice(0, 8)
  return {
    captures: Object.fromEntries(retained.map(([name, text]) => [name, capped(text, 256)])),
    truncatedValues: retained.filter(([, text]) => Buffer.byteLength(text, 'utf8') > 256).length,
    omitted: ordered.length - retained.length,
  }
}

export function parseMatch(line: string, file: string): ParsedAstMatch {
  let value: AstJsonMatch
  try {
    value = JSON.parse(line) as AstJsonMatch
  } catch (cause) {
    throw new CodingToolError('ast-grep emitted malformed JSON', 'CODING_PROCESS_FAILED', { cause })
  }
  processAssert(typeof value.file === 'string', 'ast-grep match omitted file')
  processAssert(value.file === 'STDIN' || value.file === '<stdin>' || value.file === '-', 'ast-grep reported an unexpected stdin source')
  const start = value.range?.start?.line
  const end = value.range?.end?.line
  processAssert(typeof start === 'number' && Number.isSafeInteger(start) && start >= 0, 'ast-grep match has invalid start line')
  processAssert(typeof end === 'number' && Number.isSafeInteger(end) && end >= start, 'ast-grep match has invalid end line')
  const preview = typeof value.lines === 'string' ? value.lines : typeof value.text === 'string' ? value.text : ''
  const captures = parseCaptures(value.metaVariables)
  return {
    match: { file, startLine: start + 1, endLine: end + 1, preview: capped(preview), captures: captures.captures },
    previewTruncated: Buffer.byteLength(preview, 'utf8') > 2_048,
    captureValuesTruncated: captures.truncatedValues,
    capturesOmitted: captures.omitted,
  }
}

type AstPageValue = AstMetadata & { matches: AstMatch[]; nextCursor?: string }

function renderAstPage(value: AstPageValue): string {
  let text = 'ast_grep: ' + value.matches.length + ' match(es) from ' + value.filesSearched + ' file(s)'
    + (value.totalMatches === undefined ? '' : '; total ' + value.totalMatches) + '\n'
  for (const match of value.matches) {
    text += match.file + ':' + match.startLine + '-' + match.endLine + ': ' + match.preview.replace(/\s+/gu, ' ').trim() + '\n'
  }
  if (value.nextCursor !== undefined) text += 'nextCursor: ' + value.nextCursor + '\n'
  if ((value.duplicateMatchesRemoved ?? 0) > 0) text += 'duplicateMatchesRemoved: ' + value.duplicateMatchesRemoved + '\n'
  if ((value.invalidMatchesSkipped ?? 0) > 0) text += 'invalidMatchesSkipped: ' + value.invalidMatchesSkipped + '\n'
  if ((value.matchesOmitted ?? 0) > 0) text += 'matchesOmitted: ' + value.matchesOmitted + '\n'
  if ((value.parseErrorsOmitted ?? 0) > 0) text += 'parseErrorsOmitted: ' + value.parseErrorsOmitted + '\n'
  if ((value.previewsTruncated ?? 0) > 0) text += 'previewsTruncated: ' + value.previewsTruncated + '\n'
  if ((value.captureValuesTruncated ?? 0) > 0) text += 'captureValuesTruncated: ' + value.captureValuesTruncated + '\n'
  if ((value.capturesOmitted ?? 0) > 0) text += 'capturesOmitted: ' + value.capturesOmitted + '\n'
  if (value.coverageIncomplete) text += 'coverage incomplete: ' + (value.limitReasons.join(', ') || 'parse errors') + '\n'
  return text.trimEnd()
}

function astPageBytes(value: AstPageValue): number {
  return Math.max(Buffer.byteLength(JSON.stringify(value), 'utf8'), Buffer.byteLength(renderAstPage(value), 'utf8'))
}

function boundedRender(value: AstPageValue, maxBytes: number): string {
  return capUtf8(renderAstPage(value), maxBytes)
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
  allowWindowsPartialReadOnlyProcessConfinement = false,
  execution: ToolExecutionScope = directToolExecution,
  mount?: ToolLifecycleSink,
): () => Promise<void> {
  const cursors = new CursorStore<AstMatch, AstMetadata>(cursorTtlMs, maxCursors, Math.min(config.maxOutputBytes * 4, 64 * 1024 * 1024), config.maxTotalMatches)
  const pageBudget: CursorPageBudget<AstMatch, AstMetadata> = {
    maxBytes: inlineMaxBytes,
    measure: page => astPageBytes({ matches: page.items, ...page.metadata, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) }),
  }
  const lifecycle = new AbortController()
  const active = new Set<ReturnType<typeof ctx.subprocess.spawn>>()
  const disposeRegistration = ctx.effect(() => ctx.tools.register(defineTool({
    name: 'ast_grep',
    description: `Search one exact workspace file snapshot with pinned ast-grep over stdin under ${approvalRequired ? 'one-shot approval and ' : ''}${allowWindowsPartialReadOnlyProcessConfinement ? 'operator-approved reduced Windows or full ' : 'full '}read-only confinement. Directory scans fail closed until DSH exposes atomic read confinement.`,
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
          duplicateMatchesRemoved: { type: 'integer' },
          invalidMatchesSkipped: { type: 'integer' },
          matchesOmitted: { type: 'integer' },
          parseErrorsOmitted: { type: 'integer' },
          previewsTruncated: { type: 'integer' },
          captureValuesTruncated: { type: 'integer' },
          capturesOmitted: { type: 'integer' },
          stdoutBytes: { type: 'integer', required: true },
          stderrBytes: { type: 'integer', required: true },
          maxOutputBytes: { type: 'integer', required: true },
          maxParseErrors: { type: 'integer', required: true },
          coverageIncomplete: { type: 'boolean', required: true },
          limitReasons: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: boundedRender(value as AstPageValue, inlineMaxBytes) }],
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
        const page = cursors.nextPage(owner, query, args.cursor, limit, pageBudget)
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
        allowWindowsPartialReadOnlyProcessConfinement,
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
      const stdoutBytes = Buffer.byteLength(stdout.text, 'utf8')
      const stderrBytes = Buffer.byteLength(stderr.text, 'utf8')
      const stderrLines = stderr.text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
      if (outcome.exitCode !== 0 && outcome.exitCode !== 1) {
        fail('ast-grep failed (exit ' + String(outcome.exitCode) + '): ' + capped(stderrLines.join(' | '), 4_096), 'CODING_PROCESS_FAILED')
      }
      const rawMatches: AstMatch[] = []
      let invalidMatchesSkipped = 0
      let previewsTruncated = 0
      let captureValuesTruncated = 0
      let capturesOmitted = 0
      const limitReasons = metadataBase.limitReasons
      if (stdout.lossy) limitReasons.push('stdout_output_bytes')
      if (stderr.lossy) limitReasons.push('stderr_output_bytes')
      for (const line of stdout.text.split(/\r?\n/u)) {
        if (line.trim() === '') continue
        try {
          const parsed = parseMatch(line, resolved.displayPath)
          rawMatches.push(parsed.match)
          if (parsed.previewTruncated) previewsTruncated += 1
          captureValuesTruncated += parsed.captureValuesTruncated
          capturesOmitted += parsed.capturesOmitted
        } catch (cause) {
          if (!stdout.lossy) throw cause
          invalidMatchesSkipped += 1
        }
      }
      if (invalidMatchesSkipped > 0) limitReasons.push('lossy_malformed_records')
      if (previewsTruncated > 0) limitReasons.push('preview_bytes')
      if (captureValuesTruncated > 0) limitReasons.push('capture_value_bytes')
      if (capturesOmitted > 0) limitReasons.push('capture_count')
      const unique = new Map<string, AstMatch>()
      for (const match of rawMatches) unique.set(JSON.stringify(match), match)
      const duplicateMatchesRemoved = rawMatches.length - unique.size
      const allMatches = [...unique.values()].sort((left, right) => {
        const fileOrder = left.file < right.file ? -1 : left.file > right.file ? 1 : 0
        const previewOrder = left.preview < right.preview ? -1 : left.preview > right.preview ? 1 : 0
        return fileOrder || left.startLine - right.startLine || left.endLine - right.endLine || previewOrder
      })
      const matches = allMatches.slice(0, config.maxTotalMatches)
      const matchesOmitted = allMatches.length - matches.length
      if (matchesOmitted > 0) limitReasons.push('max_total_matches')

      const uniqueStderr = [...new Set(stderrLines.map(summary => capped(summary, 256)))].sort()
      let parseErrors = uniqueStderr.slice(0, config.maxParseErrors).map(summary => ({ file: '', summary }))
      let parseErrorsOmitted = uniqueStderr.length - parseErrors.length
      if (parseErrorsOmitted > 0) limitReasons.push('max_parse_errors')
      const makeMetadata = (): AstMetadata => {
        const reasons = [...new Set(limitReasons)].sort()
        return {
          filesSearched: 1, ...(!stdout.lossy ? { totalMatches: allMatches.length } : {}), parseErrors,
          ...(duplicateMatchesRemoved === 0 ? {} : { duplicateMatchesRemoved }),
          ...(invalidMatchesSkipped === 0 ? {} : { invalidMatchesSkipped }),
          ...(matchesOmitted === 0 ? {} : { matchesOmitted }),
          ...(parseErrorsOmitted === 0 ? {} : { parseErrorsOmitted }),
          ...(previewsTruncated === 0 ? {} : { previewsTruncated }),
          ...(captureValuesTruncated === 0 ? {} : { captureValuesTruncated }),
          ...(capturesOmitted === 0 ? {} : { capturesOmitted }),
          stdoutBytes, stderrBytes, maxOutputBytes: plan.maxOutputBytes, maxParseErrors: config.maxParseErrors,
          coverageIncomplete: reasons.length > 0 || parseErrors.length > 0, limitReasons: reasons,
        }
      }
      let metadata = makeMetadata()
      const representative = matches.slice(0, Math.min(limit, 1))
      while (parseErrors.length > 0 && astPageBytes({ matches: representative, ...metadata, ...(matches.length > limit ? { nextCursor: 'x'.repeat(32) } : {}) }) > inlineMaxBytes) {
        parseErrors = parseErrors.slice(0, -1)
        parseErrorsOmitted += 1
        if (!limitReasons.includes('parse_error_page_bytes')) limitReasons.push('parse_error_page_bytes')
        metadata = makeMetadata()
      }
      const page = cursors.firstPage(owner, query, matches, metadata, limit, pageBudget)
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
