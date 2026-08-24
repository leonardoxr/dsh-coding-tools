import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { FsTargetKey, FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Config } from '../src/config.js'
import { LspManager } from '../src/lsp/lsp-manager.js'
import type { LanguageServer } from '../src/lsp/language-server.js'

describe('post-write diagnostic freshness', () => {
  it('returns no stale diagnostic counts when the exact fresh wait expires', async () => {
    const workspacePath = process.platform === 'win32' ? 'C:\\workspace' : '/workspace'
    const samplePath = process.platform === 'win32' ? 'C:\\workspace\\sample.ts' : '/workspace/sample.ts'
    const serverPath = process.platform === 'win32' ? 'C:\\fake\\server.exe' : '/fake/server'
    const root: FsTarget = { targetKey: FsTargetKey('root'), displayPath: workspacePath }
    const file: FsTarget = { targetKey: FsTargetKey('file'), displayPath: samplePath }
    const ctx = {
      fs: {
        lstat: vi.fn(async () => ({ type: 'file', version: FsVersion('v2'), size: 10 })),
        resolve: vi.fn(async (path: string) => path === workspacePath ? root : file),
        stat: vi.fn(async (target: FsTarget) => ({ type: target.targetKey === root.targetKey ? 'directory' : 'file', version: FsVersion('v2'), size: 10 })),
        contains: vi.fn(() => true),
        processPath: vi.fn((target: FsTarget) => target.displayPath),
      },
    } as unknown as Context
    const all = Config({})
    all.lsp.servers.fake = { command: serverPath, args: [], extensions: ['.ts'], languageId: 'typescript', env: {} }
    const manager = new LspManager(ctx, all.lsp)
    const latestDiagnostics = vi.fn(() => ({
      uri: 'file:///sample.ts', version: 1, sequence: 1, versioned: false, bytes: 20, truncated: false,
      diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'stale', severity: 1 }],
    }))
    const server = {
      failed: undefined,
      syncDocument: vi.fn(async () => ({ uri: 'file:///sample.ts', version: 2, sequenceBeforeSync: 1, changed: true })),
      waitForDiagnostics: vi.fn(async () => undefined),
      latestDiagnostics,
    } as unknown as LanguageServer
    const internals = manager as unknown as { servers: Map<string, LanguageServer> }
    internals.servers.set('session-a\0root\0fake', server)
    const exec = {
      signal: new AbortController().signal,
      agent: { session: { id: 'session-a', header: { cwd: workspacePath } } },
    } as unknown as ToolRunContext
    const result = await manager.diagnosticsAfterWrite({ file: 'sample.ts', text: 'const x=1', exec })
    expect(result).toMatchObject({ available: false, complete: false, fresh: false, total: 0, errors: 0, warnings: 0 })
    expect(latestDiagnostics).not.toHaveBeenCalled()
  })
})
