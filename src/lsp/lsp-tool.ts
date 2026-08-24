import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { LspConfig } from '../config.js'
import { assertInput, fail } from '../errors.js'
import { CursorStore, type CursorPageBudget } from '../pagination/cursor-store.js'
import { capUtf8 } from '../render.js'
import { directToolExecution, type ToolExecutionScope, type ToolLifecycleSink } from '../services/tool-generation.js'
import { ownerId, resolveWorkspaceEntry, resolveWorkspaceFile } from '../services/workspace-authority.js'
import type { LspItem, LspManager, NormalizedLspItems } from './lsp-manager.js'

type LspAction = 'hover' | 'definition' | 'references' | 'symbols' | 'diagnostics'

interface LspMetadata {
  action: LspAction
  server: string
  file?: string
  text?: string
  totalItems?: number
  retainedItems?: number
  duplicateItemsRemoved?: number
  invalidItemsSkipped?: number
  itemsOmitted?: number
  truncatedFields?: number
  sourceBytes?: number
  sourceLimitBytes?: number
  diagnosticsFresh?: boolean
  expectedDiagnosticVersion?: number
  diagnosticSnapshotVersion?: number
  diagnosticsStale?: boolean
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

type LspPageValue = LspMetadata & { items: LspItem[]; nextCursor?: string }

function renderLspPage(value: LspPageValue): string {
  let output = 'lsp ' + value.action + ' [' + value.server + ']' + (value.file === undefined ? '' : ' ' + value.file) + '\n'
  if (value.text !== undefined) output += value.text + '\n'
  for (const item of value.items) {
    const label = item.message ?? item.name ?? item.detail ?? ''
    output += item.file + ':' + item.startLine + ':' + item.startColumn + '-' + item.endLine + ':' + item.endColumn
      + (label === '' ? '' : ': ' + label.replace(/\s+/gu, ' ').trim()) + '\n'
  }
  if (value.nextCursor !== undefined) output += 'nextCursor: ' + value.nextCursor + '\n'
  if (value.totalItems !== undefined) output += 'totalItems: ' + value.totalItems + '\n'
  if (value.retainedItems !== undefined) output += 'retainedItems: ' + value.retainedItems + '\n'
  if ((value.duplicateItemsRemoved ?? 0) > 0) output += 'duplicateItemsRemoved: ' + value.duplicateItemsRemoved + '\n'
  if ((value.invalidItemsSkipped ?? 0) > 0) output += 'invalidItemsSkipped: ' + value.invalidItemsSkipped + '\n'
  if ((value.itemsOmitted ?? 0) > 0) output += 'itemsOmitted: ' + value.itemsOmitted + '\n'
  if ((value.truncatedFields ?? 0) > 0) output += 'truncatedFields: ' + value.truncatedFields + '\n'
  if (value.diagnosticsFresh !== undefined) output += 'diagnosticsFresh: ' + value.diagnosticsFresh + '\n'
  if (value.expectedDiagnosticVersion !== undefined) output += 'expectedDiagnosticVersion: ' + value.expectedDiagnosticVersion + '\n'
  if (value.diagnosticSnapshotVersion !== undefined) output += 'diagnosticSnapshotVersion: ' + value.diagnosticSnapshotVersion + '\n'
  if (value.diagnosticsStale === true) output += 'diagnosticsStale: true\n'
  if (value.coverageIncomplete) output += 'coverage incomplete: ' + value.limitReasons.join(', ') + '\n'
  return output.trimEnd()
}

function lspPageBytes(value: LspPageValue): number {
  return Math.max(Buffer.byteLength(JSON.stringify(value), 'utf8'), Buffer.byteLength(renderLspPage(value), 'utf8'))
}

function boundedRender(value: LspPageValue, maxBytes: number): string {
  return capUtf8(renderLspPage(value), maxBytes)
}

export function applyLspTool(
  ctx: Context,
  config: LspConfig,
  inlineMaxBytes: number,
  cursorTtlMs: number,
  maxCursors: number,
  manager: LspManager,
  execution: ToolExecutionScope = directToolExecution,
  mount?: ToolLifecycleSink,
): () => Promise<void> {
  const cursors = new CursorStore<LspItem, LspMetadata>(cursorTtlMs, maxCursors, Math.min(config.maxFrameBytes * 4, 64 * 1024 * 1024), config.maxItems)
  const pageBudget: CursorPageBudget<LspItem, LspMetadata> = {
    maxBytes: inlineMaxBytes,
    measure: (page: { items: LspItem[]; metadata: LspMetadata; nextCursor?: string }) => lspPageBytes({
      ...page.metadata,
      items: page.items,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    }),
  }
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
          retainedItems: { type: 'integer' },
          duplicateItemsRemoved: { type: 'integer' },
          invalidItemsSkipped: { type: 'integer' },
          itemsOmitted: { type: 'integer' },
          truncatedFields: { type: 'integer' },
          sourceBytes: { type: 'integer' },
          sourceLimitBytes: { type: 'integer' },
          diagnosticsFresh: { type: 'boolean' },
          expectedDiagnosticVersion: { type: 'integer' },
          diagnosticSnapshotVersion: { type: 'integer' },
          diagnosticsStale: { type: 'boolean' },
          nextCursor: { type: 'string' },
          coverageIncomplete: { type: 'boolean', required: true },
          limitReasons: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: boundedRender(value as LspPageValue, inlineMaxBytes) }],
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
        const page = cursors.nextPage(owner, query, args.cursor, limit, pageBudget)
        return { ...page.metadata, items: page.items, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) }
      }

      if (action !== 'symbols' || scope !== 'workspace') assertInput(args.file !== undefined, 'file is required for lsp action ' + action)
      const resolved = args.file === undefined
        ? await resolveWorkspaceEntry(ctx, exec, '.')
        : await resolveWorkspaceFile(ctx, exec, args.file)
      if (args.file !== undefined && resolved.info.size !== undefined && resolved.info.size > config.maxDocumentBytes) {
        fail('file is ' + resolved.info.size + ' bytes; complete LSP synchronization is limited to ' + config.maxDocumentBytes + ' bytes', 'CODING_LIMIT_EXCEEDED')
      }
      const selected = manager.selectProfile(args.file, args.profile)
      const server = await manager.serverFor(exec, resolved, selected.name, selected.config)
      let normalized: NormalizedLspItems = { items: [], totalItems: 0, duplicateItemsRemoved: 0, invalidItemsSkipped: 0, itemsOmitted: 0, truncatedFields: 0 }
      let text: string | undefined
      let sourceBytes: number | undefined
      let diagnosticsFresh: boolean | undefined
      let expectedDiagnosticVersion: number | undefined
      let diagnosticSnapshotVersion: number | undefined
      let diagnosticsStale: boolean | undefined
      let exactTotalItems = true
      const limitReasons: string[] = []

      if (action === 'symbols' && scope === 'workspace') {
        assertInput(args.query !== undefined && args.query.length <= 1_024, 'workspace symbols require query up to 1024 characters')
        if (args.file !== undefined) {
          const synced = await manager.syncResolved(server, exec, resolved)
          sourceBytes = synced.sourceBytes
        }
        const raw = await server.request<unknown>('workspace/symbol', { query: args.query }, exec)
        normalized = await manager.symbolItems(resolved.root, args.file ?? '', raw, exec)
      } else {
        if (args.file === undefined) fail('file is required', 'CODING_INVALID_INPUT')
        const synced = await manager.syncResolved(server, exec, resolved)
        sourceBytes = synced.sourceBytes
        const positionActions: LspAction[] = ['hover', 'definition', 'references']
        let position: { line: number; character: number } | undefined
        if (positionActions.includes(action)) {
          const line = integer(args.line, 'line')
          const column = integer(args.column, 'column')
          assertInput(line <= synced.totalLines, 'line exceeds total line count ' + synced.totalLines)
          const sourceLine = synced.document.lines[line - 1]
          assertInput(sourceLine !== undefined && column <= sourceLine.text.length + 1, 'column exceeds UTF-16 line length ' + ((sourceLine?.text.length ?? 0) + 1))
          position = { line: line - 1, character: column - 1 }
        }
        const document = { uri: synced.synced.uri }
        if (action === 'hover') {
          const raw = await server.request<unknown>('textDocument/hover', { textDocument: document, position }, exec)
          const hover = manager.hoverText(raw)
          text = hover.text
          if (hover.truncated) limitReasons.push('hover_text_normalization_limit')
          if (text !== undefined) {
            const textBudget = Math.max(256, Math.floor(inlineMaxBytes / 2))
            const capped = capUtf8(text, textBudget)
            if (capped !== text) limitReasons.push('hover_text_page_bytes')
            text = capped
          }
        } else if (action === 'definition') {
          const raw = await server.request<unknown>('textDocument/definition', { textDocument: document, position }, exec)
          normalized = await manager.locationItems(resolved.root, raw, exec)
        } else if (action === 'references') {
          const raw = await server.request<unknown>('textDocument/references', { textDocument: document, position, context: { includeDeclaration: true } }, exec)
          normalized = await manager.locationItems(resolved.root, raw, exec)
        } else if (action === 'symbols') {
          const raw = await server.request<unknown>('textDocument/documentSymbol', { textDocument: document }, exec)
          normalized = await manager.symbolItems(resolved.root, args.file, raw, exec)
        } else if (action === 'diagnostics') {
          const current = server.currentDiagnostics(synced.synced.uri, synced.synced.version)
          const freshSnapshot = current ?? await server.waitForDiagnostics(
            synced.synced.uri, synced.synced.version, synced.synced.sequenceBeforeSync, config.inlineDiagnosticsWaitMs,
          )
          diagnosticsFresh = freshSnapshot !== undefined
          expectedDiagnosticVersion = synced.synced.version
          if (freshSnapshot === undefined) limitReasons.push('diagnostics_not_fresh_before_timeout')
          const selectedSnapshot = freshSnapshot ?? server.latestDiagnostics(synced.synced.uri)
          diagnosticSnapshotVersion = selectedSnapshot?.version
          diagnosticsStale = selectedSnapshot !== undefined && freshSnapshot === undefined
          if (selectedSnapshot?.itemLimitHit === true) limitReasons.push('diagnostics_item_retention_limit')
          if (selectedSnapshot?.byteLimitHit === true) limitReasons.push('diagnostics_byte_retention_limit')
          if ((selectedSnapshot?.serializationDrops ?? 0) > 0) limitReasons.push('diagnostics_serialization_drops')
          if (selectedSnapshot?.truncated === true) exactTotalItems = false
          normalized = manager.diagnosticItems(args.file, selectedSnapshot)
          if (selectedSnapshot !== undefined) {
            normalized = {
              ...normalized,
              duplicateItemsRemoved: normalized.duplicateItemsRemoved + selectedSnapshot.duplicateDiagnosticsRemoved,
            }
          }
        }
      }

      if (normalized.invalidItemsSkipped > 0) limitReasons.push('invalid_or_outside_workspace_items')
      if (normalized.itemsOmitted > 0) limitReasons.push('result_item_limit')
      if (normalized.truncatedFields > 0) limitReasons.push('normalized_field_bytes')
      const stableReasons = [...new Set(limitReasons)].sort()
      const coverageIncomplete = stableReasons.length > 0
      const metadata: LspMetadata = {
        action, server: selected.name, ...(args.file === undefined ? {} : { file: args.file }),
        ...(text === undefined ? {} : { text }),
        ...(exactTotalItems ? { totalItems: normalized.totalItems } : {}),
        retainedItems: normalized.items.length,
        ...(normalized.duplicateItemsRemoved === 0 ? {} : { duplicateItemsRemoved: normalized.duplicateItemsRemoved }),
        ...(normalized.invalidItemsSkipped === 0 ? {} : { invalidItemsSkipped: normalized.invalidItemsSkipped }),
        ...(normalized.itemsOmitted === 0 ? {} : { itemsOmitted: normalized.itemsOmitted }),
        ...(normalized.truncatedFields === 0 ? {} : { truncatedFields: normalized.truncatedFields }),
        ...(sourceBytes === undefined ? {} : { sourceBytes, sourceLimitBytes: config.maxDocumentBytes }),
        ...(diagnosticsFresh === undefined ? {} : { diagnosticsFresh }),
        ...(expectedDiagnosticVersion === undefined ? {} : { expectedDiagnosticVersion }),
        ...(diagnosticSnapshotVersion === undefined ? {} : { diagnosticSnapshotVersion }),
        ...(diagnosticsStale === undefined ? {} : { diagnosticsStale }),
        coverageIncomplete, limitReasons: stableReasons,
      }
      const page = cursors.firstPage(owner, query, normalized.items, metadata, limit, pageBudget)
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
