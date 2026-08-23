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

function positiveInteger(value: number | undefined, fallback: number, name: string, max: number): number {
  const resolved = value ?? fallback
  assertInput(Number.isSafeInteger(resolved) && resolved >= 1 && resolved <= max, `${name} must be an integer from 1 to ${max}`)
  return resolved
}

function boundedRender(value: {
  file: string
  version: string
  offset: number
  totalLines: number
  lines: Array<{ number: number; text: string }>
  truncated: boolean
}, maxBytes: number): string {
  const header = `${value.file} v=${value.version} lines ${value.offset}-${value.lines.at(-1)?.number ?? value.offset - 1}/${value.totalLines}
`
  let output = header
  let rendered = 0
  for (const line of value.lines) {
    const next = `${line.number}: ${line.text}
`
    if (Buffer.byteLength(output) + Buffer.byteLength(next) > maxBytes) break
    output += next
    rendered += 1
  }
  if (rendered < value.lines.length || value.truncated) {
    const nextOffset = value.lines[rendered]?.number ?? (value.lines.at(-1)?.number ?? value.offset - 1) + 1
    output += `… continue with offset=${nextOffset}`
  }
  return capUtf8(output.trimEnd(), maxBytes)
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
        },
      },
      render: (_args, value) => [{ type: 'text', text: boundedRender(value, inlineMaxBytes) }],
    },
    isConcurrencySafe: () => true,
    execute(args, exec) {
      return execution.run(exec, async exec => {
      assertKnownKeys(args as Record<string, unknown>, ['file', 'offset', 'limit'])
      assertInput(args.file.length > 0, 'file must be non-empty')
      const offset = positiveInteger(args.offset, 1, 'offset', Number.MAX_SAFE_INTEGER)
      const limit = positiveInteger(args.limit, config.defaultLines, 'limit', config.maxLines)
      const resolved = await resolveWorkspaceFile(ctx, exec, args.file)
      const stable = await readStableFile(ctx, exec, resolved.target, config.maxBytes, resolved.info)
      assertInput(offset <= stable.document.lines.length, `offset exceeds total line count ${stable.document.lines.length}`)

      const selected: Array<{ number: number; text: string }> = []
      let selectedBytes = 0
      for (const line of stable.document.lines.slice(offset - 1, offset - 1 + limit)) {
        const bytes = Buffer.byteLength(line.text, 'utf8')
        if (selectedBytes + bytes > config.maxBytes) break
        selected.push({ number: line.number, text: line.text })
        selectedBytes += bytes
      }
      const endLine = selected.at(-1)?.number ?? offset - 1
      const owner = ownerId(exec)
      observations.record({
        owner,
        target: stable.target,
        version: stable.version,
        providerVersion: stable.info.version,
        ...(endLine >= offset ? { interval: { start: offset, end: endLine } } : {}),
        snapshot: stable.bytes,
      })
      ctx.emit('fs/observed', stable.target, { kind: 'present', version: stable.info.version }, exec)
      return {
        file: resolved.displayPath,
        version: stable.version,
        offset,
        totalLines: stable.document.lines.length,
        lines: selected,
        truncated: offset > 1 || endLine < stable.document.lines.length,
      }
      })
    },
  })), 'dsh-coding-tools.tool.code-read')
}
