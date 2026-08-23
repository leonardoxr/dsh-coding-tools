import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { CodeReadConfig, LspConfig } from '../config.js'
import { assertInput, fail } from '../errors.js'
import { CursorStore } from '../pagination/cursor-store.js'
import { capUtf8 } from '../render.js'
import { directToolExecution, type ToolExecutionScope, type ToolLifecycleSink } from '../services/tool-generation.js'
import { ownerId, resolveWorkspaceEntry, resolveWorkspaceFile } from '../services/workspace-authority.js'
import type { LspItem, LspManager } from './lsp-manager.js'

type LspAction = 'hover' | 'definition' | 'references' | 'symbols' | 'diagnostics'

interface LspMetadata {
  action: LspAction
  server: string
  file?: string
  text?: string
  totalItems?: number
  diagnosticsFresh?: boolean
  coverageIncomplete: boolean
  limitReasons: string[]
}

function queryKey(input: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('base64url')
}

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key))
  assertInput(unknown.length === 0, `unknown lsp argument(s): ${unknown.join(', ')}`)
}

function integer(value: number | undefined, name: string): number {
  assertInput(value !== undefined && Number.isSafeInteger(value) && value >= 1, `${name} must be a positive integer`)
  return value
}

function boundedRender(value: { action: string; server: string; file?: string | undefined; text?: string | undefined; items: LspItem[]; nextCursor?: string | undefined; diagnosticsFresh?: boolean | undefined; coverageIncomplete: boolean; limitReasons: string[] }, maxBytes: number): string {
  let output = `lsp ${value.action} [${value.server}]${value.file === undefined ? '' : ` ${value.file}`}
`
  if (value.text !== undefined) output += value.text + '\n'
  for (const item of value.items) {
    const label = item.message ?? item.name ?? item.detail ?? ''
    const next = `${item.file}:${item.startLine}:${item.startColumn}-${item.endLine}:${item.endColumn}${label === '' ? '' : `: ${label.replace(/\s+/gu, ' ').trim()}`}
`
    if (Buffer.byteLength(output + next, 'utf8') > maxBytes) break
    output += next
  }
  if (value.nextCursor !== undefined) output += `nextCursor: ${value.nextCursor}
`
  if (value.diagnosticsFresh !== undefined) output += `diagnosticsFresh: ${value.diagnosticsFresh}
`
  if (value.coverageIncomplete) output += `coverage incomplete: ${value.limitReasons.join(', ')}
`
  return capUtf8(output.trimEnd(), maxBytes)
}

export function applyLspTool(
  ctx: Context,
  config: LspConfig,
  readConfig: CodeReadConfig,
  inlineMaxBytes: number,
  cursorTtlMs: number,
  maxCursors: number,
  manager: LspManager,
  execution: ToolExecutionScope = directToolExecution,
  mount?: ToolLifecycleSink,
): () => Promise<void> {
  const cursors = new CursorStore<LspItem, LspMetadata>(cursorTtlMs, maxCursors, Math.min(config.maxFrameBytes * 4, 64 * 1024 * 1024), config.maxItems)
  const disposeRegistration = ctx.effect(() => ctx.tools.register(defineTool({
    name: 'lsp',
    description: 'Query an operator-configured persistent language server in read-only mode. Process startup follows the coding-tools approval policy.',
    parameters: {
      action: { type: 'string', required: true, enum: ['hover', 'definition', 'references', 'symbols', 'diagnostics'] },
      file: { type: 'string', description: 'Workspace file. Optional only for workspace symbols.' },
      line: { type: 'integer', description: 'One-indexed line for hover, definition, or references.' },
      column: { type: 'integer', description: 'One-indexed UTF-16 column for hover, definition, or references.' },
      query: { type: 'string', description: 'Workspace symbol query.' },
      scope: { type: 'string', enum: ['document', 'workspace'], default: 'document' },
      profile: { type: 'string', description: 'Configured server profile; required when selection is ambiguous.' },
      limit: { type: 'integer', description: `Page size up to ${config.maxReferencesPerPage}.` },
      cursor: { type: 'string', description: 'Owner-scoped continuation from an identical query.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, properties: {
          action: { type: 'string', required: true },
          server: { type: 'string', required: true },
          file: { type: 'string' },
          text: { type: 'string' },
          items: {
            type: 'array', required: true, items: {
              type: 'object', additionalProperties: false, properties: {
                file: { type: 'string', required: true },
                startLine: { type: 'integer', required: true },
                startColumn: { type: 'integer', required: true },
                endLine: { type: 'integer', required: true },
                endColumn: { type: 'integer', required: true },
                name: { type: 'string' },
                kind: { type: 'string' },
                detail: { type: 'string' },
                message: { type: 'string' },
                severity: { type: 'string' },
                code: { type: 'string' },
                source: { type: 'string' },
              },
            },
          },
          totalItems: { type: 'integer' },
          diagnosticsFresh: { type: 'boolean' },
          nextCursor: { type: 'string' },
          coverageIncomplete: { type: 'boolean', required: true },
          limitReasons: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: boundedRender(value, inlineMaxBytes) }],
    },
    execute(args, exec) {
      return execution.run(exec, async exec => {
      const action = args.action as LspAction
      assertInput(['hover', 'definition', 'references', 'symbols', 'diagnostics'].includes(action), 'unsupported LSP action')
      const shared = ['action', 'profile', 'limit', 'cursor']
      const allowed = action === 'symbols'
        ? [...shared, 'file', 'query', 'scope']
        : action === 'diagnostics'
          ? [...shared, 'file']
          : [...shared, 'file', 'line', 'column']
      assertKnownKeys(args as Record<string, unknown>, allowed)
      const scope = args.scope ?? 'document'
      const limit = args.limit ?? config.maxReferencesPerPage
      assertInput(Number.isSafeInteger(limit) && limit >= 1 && limit <= config.maxReferencesPerPage, `limit must be 1-${config.maxReferencesPerPage}`)
      const query = queryKey({ action, file: args.file ?? null, line: args.line ?? null, column: args.column ?? null, query: args.query ?? null, scope, profile: args.profile ?? null })
      const owner = ownerId(exec)
      if (args.cursor !== undefined) {
        const page = cursors.nextPage(owner, query, args.cursor, limit)
        return { ...page.metadata, items: page.items, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) }
      }

      if (action !== 'symbols' || scope !== 'workspace') assertInput(args.file !== undefined, `file is required for lsp action ${action}`)
      const resolved = args.file === undefined
        ? await resolveWorkspaceEntry(ctx, exec, '.')
        : await resolveWorkspaceFile(ctx, exec, args.file)
      const selected = manager.selectProfile(args.file, args.profile)
      const server = await manager.serverFor(exec, resolved, selected.name, selected.config)
      let items: LspItem[] = []
      let text: string | undefined
      let diagnosticsFresh: boolean | undefined
      const limitReasons: string[] = []

      if (action === 'symbols' && scope === 'workspace') {
        assertInput(args.query !== undefined && args.query.length <= 1_024, 'workspace symbols require query up to 1024 characters')
        const raw = await server.request<unknown>('workspace/symbol', { query: args.query }, exec)
        const normalized = await manager.symbolItems(resolved.root, '', raw)
        items = normalized.items
        if (normalized.skipped > 0) limitReasons.push('invalid_or_outside_workspace_locations')
      } else {
        if (args.file === undefined) fail('file is required', 'CODING_INVALID_INPUT')
        const synced = await manager.syncResolved(server, exec, resolved)
        const positionActions: LspAction[] = ['hover', 'definition', 'references']
        let position: { line: number; character: number } | undefined
        if (positionActions.includes(action)) {
          const line = integer(args.line, 'line')
          const column = integer(args.column, 'column')
          assertInput(line <= synced.totalLines, `line exceeds total line count ${synced.totalLines}`)
          position = { line: line - 1, character: column - 1 }
        }
        const document = { uri: synced.synced.uri }
        if (action === 'hover') {
          const raw = await server.request<unknown>('textDocument/hover', { textDocument: document, position }, exec)
          text = manager.hoverText(raw)
        } else if (action === 'definition') {
          const raw = await server.request<unknown>('textDocument/definition', { textDocument: document, position }, exec)
          const normalized = await manager.locationItems(resolved.root, raw)
          items = normalized.items
          if (normalized.skipped > 0) limitReasons.push('invalid_or_outside_workspace_locations')
        } else if (action === 'references') {
          const raw = await server.request<unknown>('textDocument/references', { textDocument: document, position, context: { includeDeclaration: true } }, exec)
          const normalized = await manager.locationItems(resolved.root, raw)
          items = normalized.items
          if (normalized.skipped > 0) limitReasons.push('invalid_or_outside_workspace_locations')
        } else if (action === 'symbols') {
          const raw = await server.request<unknown>('textDocument/documentSymbol', { textDocument: document }, exec)
          const normalized = await manager.symbolItems(resolved.root, args.file, raw)
          items = normalized.items
          if (normalized.skipped > 0) limitReasons.push('invalid_symbol_entries')
        } else if (action === 'diagnostics') {
          const current = server.currentDiagnostics(synced.synced.uri, synced.synced.version)
          const freshSnapshot = current ?? await server.waitForDiagnostics(
            synced.synced.uri, synced.synced.version, synced.synced.sequenceBeforeSync, config.inlineDiagnosticsWaitMs,
          )
          diagnosticsFresh = freshSnapshot !== undefined
          if (freshSnapshot === undefined) limitReasons.push('diagnostics_unversioned_or_timeout')
          const selectedSnapshot = freshSnapshot ?? server.latestDiagnostics(synced.synced.uri)
          if (selectedSnapshot?.truncated === true) limitReasons.push('diagnostics_retention_truncated')
          items = manager.diagnosticItems(args.file, selectedSnapshot)
        }
      }

      if (items.length > config.maxItems) {
        items = items.slice(0, config.maxItems)
        limitReasons.push('max_items')
      }
      const coverageIncomplete = limitReasons.length > 0
      const metadata: LspMetadata = {
        action, server: selected.name, ...(args.file === undefined ? {} : { file: args.file }),
        ...(text === undefined ? {} : { text }),
        ...(coverageIncomplete ? {} : { totalItems: items.length }),
        ...(diagnosticsFresh === undefined ? {} : { diagnosticsFresh }),
        coverageIncomplete, limitReasons,
      }
      const page = cursors.firstPage(owner, query, items, metadata, limit)
      return { ...page.metadata, items: page.items, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) }
      })
    },
  })), 'dsh-coding-tools.tool.lsp')
  const disposeResources = async () => cursors.clear()
  mount?.registration(disposeRegistration)
  mount?.resource(disposeResources)
  return async () => {
    await disposeRegistration()
    await disposeResources()
  }
}
