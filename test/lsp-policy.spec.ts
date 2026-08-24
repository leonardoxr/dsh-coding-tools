import { describe, expect, it } from 'vitest'
import { boundDiagnostics, isFreshDiagnosticSnapshot, readOnlyServerRequest, type DiagnosticSnapshot } from '../src/lsp/language-server.js'

function snapshot(input: Partial<DiagnosticSnapshot> = {}): DiagnosticSnapshot {
  return {
    uri: 'file:///workspace/a.ts', version: 2, sequence: 4, versioned: true, diagnostics: [], bytes: 2, truncated: false,
    totalDiagnostics: 0, duplicateDiagnosticsRemoved: 0, itemLimitHit: false, byteLimitHit: false, serializationDrops: 0,
    ...input,
  }
}

describe('read-only LSP policy', () => {
  it('explicitly rejects server-requested workspace edits and documents', () => {
    expect(readOnlyServerRequest('workspace/applyEdit', 'file:///workspace')).toMatchObject({ applied: false })
    expect(readOnlyServerRequest('window/showDocument', 'file:///workspace')).toEqual({ success: false })
    expect(() => readOnlyServerRequest('workspace/executeCommand', 'file:///workspace')).toThrow(/unsupported/u)
  })

  it('bounds retained diagnostics by both item count and aggregate bytes', () => {
    const result = boundDiagnostics([{ message: 'x'.repeat(100) }, { message: 'small' }], 10, 32)
    expect(result.truncated).toBe(true)
    expect(result.bytes).toBeLessThanOrEqual(32)
    expect(result.diagnostics).toEqual([{ message: 'small' }])
    expect(result.byteLimitHit).toBe(true)
  })

  it('never certifies versionless or stale diagnostics as fresh', () => {
    expect(isFreshDiagnosticSnapshot(snapshot({ versioned: false }), 2, 3)).toBe(false)
    expect(isFreshDiagnosticSnapshot(snapshot({ version: 1 }), 2, 3)).toBe(false)
    expect(isFreshDiagnosticSnapshot(snapshot({ sequence: 3 }), 2, 3)).toBe(false)
    expect(isFreshDiagnosticSnapshot(snapshot(), 2, 3)).toBe(true)
  })
})
