import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { FsTargetKey, FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { LanguageServer } from '../src/lsp/language-server.js'
import type { WorkspaceTarget } from '../src/services/workspace-authority.js'
import { Config } from '../src/config.js'
import { LspManager, normalizeLspItems } from '../src/lsp/lsp-manager.js'

describe('LSP result normalization', () => {
  it('deduplicates, sorts, then caps with explicit counts', () => {
    const a = { file: 'b.ts', startLine: 2, startColumn: 1, endLine: 2, endColumn: 2, name: 'b' }
    const b = { file: 'a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 2, name: 'a' }
    const c = { file: 'c.ts', startLine: 3, startColumn: 1, endLine: 3, endColumn: 2, name: 'c' }
    const result = normalizeLspItems([a, b, a, c], 1, 2)
    expect(result.items.map(item => item.file)).toEqual(['a.ts', 'b.ts'])
    expect(result.totalItems).toBe(3)
    expect(result.duplicateItemsRemoved).toBe(1)
    expect(result.invalidItemsSkipped).toBe(1)
    expect(result.itemsOmitted).toBe(1)
  })

  it('caps hover by UTF-8 bytes without breaking JSON-safe text', () => {
    const all = Config({})
    const manager = new LspManager({} as Context, all.lsp)
    const result = manager.hoverText({ contents: '😀'.repeat(10_000) })
    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(result.text ?? '', 'utf8')).toBeLessThanOrEqual(16_384)
    expect(() => JSON.stringify(result)).not.toThrow()
  })

  it('synchronizes the complete file under the LSP document budget', async () => {
    const all = Config({})
    const root: FsTarget = { targetKey: FsTargetKey('root'), displayPath: 'C:\\workspace' }
    const file: FsTarget = { targetKey: FsTargetKey('file'), displayPath: 'C:\\workspace\\large.ts' }
    const source = Buffer.from('x'.repeat(all.codeRead.maxBytes + 1))
    let receivedLimit = 0
    const ctx = {
      fs: {
        stat: async () => ({ type: 'file', version: FsVersion('v1'), size: source.byteLength }),
        readBytes: async (_target: FsTarget, _signal: AbortSignal, limit: number) => { receivedLimit = limit; return source },
        processPath: (target: FsTarget) => target.displayPath,
      },
    } as unknown as Context
    const manager = new LspManager(ctx, all.lsp)
    const syncDocument = async (input: { text: string }) => ({ uri: 'file:///large.ts', version: 1, sequenceBeforeSync: 0, changed: true, text: input.text })
    const server = { syncDocument } as unknown as LanguageServer
    const resolved = { root, target: file, displayPath: 'large.ts', info: { type: 'file', version: FsVersion('v1'), size: source.byteLength } } as WorkspaceTarget
    const exec = { signal: new AbortController().signal } as ToolRunContext
    const synced = await manager.syncResolved(server, exec, resolved)
    expect(receivedLimit).toBe(all.lsp.maxDocumentBytes)
    expect(synced.sourceBytes).toBe(source.byteLength)
    expect(synced.text).toHaveLength(source.byteLength)
  })

  it('reports byte-truncated diagnostic fields as incomplete normalization', () => {
    const all = Config({})
    const manager = new LspManager({} as Context, all.lsp)
    const result = manager.diagnosticItems('sample.ts', {
      uri: 'file:///sample.ts', version: 1, sequence: 1, versioned: true, bytes: 10, truncated: false,
      totalDiagnostics: 1, duplicateDiagnosticsRemoved: 0, itemLimitHit: false, byteLimitHit: false, serializationDrops: 0,
      diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: '😀'.repeat(3_000) }],
    })
    expect(result.truncatedFields).toBe(1)
    expect(Buffer.byteLength(result.items[0]!.message ?? '', 'utf8')).toBeLessThanOrEqual(4_096)
  })
})
