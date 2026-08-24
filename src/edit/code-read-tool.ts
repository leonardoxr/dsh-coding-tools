import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { CodeReadConfig } from '../config.js'
import { assertInput } from '../errors.js'
import { capUtf8 } from '../render.js'
import { directToolExecution, type ToolExecutionScope } from '../services/tool-generation.js'
import { ownerId, resolveWorkspaceFile } from '../services/workspace-authority.js'
import type { ObservationStore } from './observations.js'
import { readStableFile } from './text-document.js'

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key))
  assertInput(unknown.length === 0, `unknown code_read argument(s): ${unknown.join(', ')}`)
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  assertInput(Number.isSafeInteger(resolved) && resolved >= 1, name + ' must be a positive integer')
  return resolved
}

interface CodeReadValue {
  file: string
  version: string
  offset: number
  totalLines: number
  lines: Array<{ number: number; text: string }>
  truncated: boolean
  returnedLines: number
  returnedBytes: number
  pageBytes: number
  requestedLimit: number
  effectiveLimit: number
  nextOffset?: number
  oversizedLine?: number
  oversizedLineBytes?: number
  oversizedLinePreview?: string
  coverageIncomplete: boolean
  limitReasons: string[]
  maxResultBytes: number
  maxFileBytes: number
}

function renderCodeRead(value: CodeReadValue): string {
  let output = value.file + ' v=' + value.version + ' lines ' + value.offset + '-' + (value.lines.at(-1)?.number ?? value.offset - 1) + '/' + value.totalLines + '\n'
  for (const line of value.lines) output += line.number + ': ' + line.text + '\n'
  if (value.oversizedLine !== undefined) {
    output += 'line ' + value.oversizedLine + ' is ' + value.oversizedLineBytes + ' UTF-8 bytes; unobserved preview: ' + (value.oversizedLinePreview ?? '') + '\n'
  }
  if (value.nextOffset !== undefined) output += 'continue with offset=' + value.nextOffset + '\n'
  if (value.coverageIncomplete) output += 'coverage incomplete: ' + value.limitReasons.join(', ') + '\n'
  return output.trimEnd()
}

function codeReadPageBytes(value: Omit<CodeReadValue, 'pageBytes'> & { pageBytes?: number }): number {
  return Math.max(Buffer.byteLength(JSON.stringify(value), 'utf8'), Buffer.byteLength(renderCodeRead({ ...value, pageBytes: value.pageBytes ?? 0 }), 'utf8'))
}

function finalizeCodeReadPage(value: Omit<CodeReadValue, 'pageBytes'>): CodeReadValue {
  let pageBytes = 0
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const next = codeReadPageBytes({ ...value, pageBytes })
    if (next === pageBytes) break
    pageBytes = next
  }
  return { ...value, pageBytes }
}

function boundedRender(value: CodeReadValue, maxBytes: number): string {
  return capUtf8(renderCodeRead(value), maxBytes)
}

export function applyCodeReadTool(
  ctx: Context,
  config: CodeReadConfig,
  inlineMaxBytes: number,
  observations: ObservationStore,
  execution: ToolExecutionScope = directToolExecution,
): () => Promise<void> {
  return ctx.effect(() => ctx.tools.register(defineTool({
    name: 'code_read',
    description: 'Read a bounded UTF-8 code range and return an exact-byte version token required by edit_ranges.',
    parameters: {
      file: { type: 'string', required: true, description: 'Workspace-relative or in-workspace absolute file path.' },
      offset: { type: 'integer', description: 'One-indexed first line. Defaults to 1.' },
      limit: { type: 'integer', description: `Maximum lines, up to ${config.maxLines}.` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file: { type: 'string', required: true },
          version: { type: 'string', required: true },
          offset: { type: 'integer', required: true },
          totalLines: { type: 'integer', required: true },
          lines: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                number: { type: 'integer', required: true },
                text: { type: 'string', required: true },
              },
            },
          },
          truncated: { type: 'boolean', required: true },
          returnedLines: { type: 'integer', required: true },
          returnedBytes: { type: 'integer', required: true },
          pageBytes: { type: 'integer', required: true },
          requestedLimit: { type: 'integer', required: true },
          effectiveLimit: { type: 'integer', required: true },
          nextOffset: { type: 'integer' },
          oversizedLine: { type: 'integer' },
          oversizedLineBytes: { type: 'integer' },
          oversizedLinePreview: { type: 'string' },
          coverageIncomplete: { type: 'boolean', required: true },
          limitReasons: { type: 'array', required: true, items: { type: 'string' } },
          maxResultBytes: { type: 'integer', required: true },
          maxFileBytes: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: boundedRender(value as CodeReadValue, inlineMaxBytes) }],
    },
    isConcurrencySafe: () => true,
    execute(args, exec) {
      return execution.run(exec, async exec => {
      assertKnownKeys(args as Record<string, unknown>, ['file', 'offset', 'limit'])
      assertInput(args.file.length > 0, 'file must be non-empty')
      const offset = positiveInteger(args.offset, 1, 'offset')
      const requestedLimit = positiveInteger(args.limit, config.defaultLines, 'limit')
      const effectiveLimit = Math.min(requestedLimit, config.maxLines)
      const resolved = await resolveWorkspaceFile(ctx, exec, args.file)
      const stable = await readStableFile(ctx, exec, resolved.target, config.maxFileBytes, resolved.info)
      assertInput(offset <= stable.document.lines.length, `offset exceeds total line count ${stable.document.lines.length}`)

      const maxResultBytes = Math.min(config.maxBytes, inlineMaxBytes)
      const candidateLines: Array<{ number: number; text: string }> = []
      let candidateBytes = 0
      for (const line of stable.document.lines.slice(offset - 1, offset - 1 + effectiveLimit)) {
        const bytes = Buffer.byteLength(line.text, 'utf8')
        if (candidateBytes + bytes > config.maxBytes) break
        candidateLines.push({ number: line.number, text: line.text })
        candidateBytes += bytes
      }
      let selected = [...candidateLines]
      let limitReasons: string[] = requestedLimit > effectiveLimit ? ['requested_limit_clamped'] : []

      const buildPage = (lines: Array<{ number: number; text: string }>, extra: Partial<Pick<CodeReadValue, 'oversizedLine' | 'oversizedLineBytes' | 'oversizedLinePreview'>> = {}): CodeReadValue => {
        const endLine = lines.at(-1)?.number ?? offset - 1
        const nextOffset = extra.oversizedLine === undefined
          ? (endLine < stable.document.lines.length ? endLine + 1 : undefined)
          : (offset < stable.document.lines.length ? offset + 1 : undefined)
        const reasons = [...new Set(limitReasons)].sort()
        return finalizeCodeReadPage({
          file: resolved.displayPath, version: stable.version, offset, totalLines: stable.document.lines.length, lines,
          truncated: offset > 1 || nextOffset !== undefined || extra.oversizedLine !== undefined,
          returnedLines: lines.length, returnedBytes: lines.reduce((sum, line) => sum + Buffer.byteLength(line.text, 'utf8'), 0),
          requestedLimit, effectiveLimit, ...(nextOffset === undefined ? {} : { nextOffset }), ...extra,
          coverageIncomplete: reasons.length > 0 || nextOffset !== undefined || extra.oversizedLine !== undefined,
          limitReasons: reasons, maxResultBytes, maxFileBytes: config.maxFileBytes,
        })
      }

      if (candidateLines.length < Math.min(effectiveLimit, stable.document.lines.length - offset + 1)) limitReasons.push('result_text_bytes')
      else if ((candidateLines.at(-1)?.number ?? offset - 1) < stable.document.lines.length) limitReasons.push('line_limit')
      let page = buildPage(selected)
      while (selected.length > 0 && page.pageBytes > maxResultBytes) {
        selected = selected.slice(0, -1)
        if (!limitReasons.includes('result_page_bytes')) limitReasons.push('result_page_bytes')
        page = buildPage(selected)
      }
      if (selected.length === 0) {
        const sourceLine = stable.document.lines[offset - 1]
        const sourceBytes = Buffer.byteLength(sourceLine?.text ?? '', 'utf8')
        if (!limitReasons.includes('oversized_line')) limitReasons.push('oversized_line')
        let previewBudget = Math.max(0, Math.floor(maxResultBytes / 4))
        page = buildPage([], { oversizedLine: offset, oversizedLineBytes: sourceBytes, oversizedLinePreview: capUtf8(sourceLine?.text ?? '', previewBudget) })
        while (page.pageBytes > maxResultBytes && previewBudget > 0) {
          previewBudget = Math.max(0, previewBudget - Math.max(1, page.pageBytes - maxResultBytes))
          page = buildPage([], { oversizedLine: offset, oversizedLineBytes: sourceBytes, oversizedLinePreview: capUtf8(sourceLine?.text ?? '', previewBudget) })
        }
      }
      assertInput(page.pageBytes <= maxResultBytes, 'configured code_read result byte limit is too small for its metadata envelope')
      const endLine = selected.at(-1)?.number ?? offset - 1
      const observation = observations.record({
        owner: ownerId(exec), target: stable.target, version: stable.version, providerVersion: stable.info.version,
        ...(endLine >= offset ? { interval: { start: offset, end: endLine } } : {}), snapshot: stable.bytes,
      })
      if (observation.intervals.some(interval => interval.start <= 1 && interval.end >= stable.document.lines.length)) {
        ctx.emit('fs/observed', stable.target, { kind: 'present', version: stable.info.version }, exec)
      }
      return page
      })
    },
  })), 'dsh-coding-tools.tool.code-read')
}
