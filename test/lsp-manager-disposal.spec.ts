import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Config } from '../src/config.js'
import { LspManager } from '../src/lsp/lsp-manager.js'
import type { LanguageServer } from '../src/lsp/language-server.js'

describe('LSP manager disposal', () => {
  it('rejects and retains ownership when a server cannot quiesce', async () => {
    const all = Config({})
    const manager = new LspManager({} as Context, all.lsp, all.codeRead)
    const failure = new Error('language server process tree did not quiesce')
    const server = { dispose: vi.fn(async () => { throw failure }) } as unknown as LanguageServer
    const internals = manager as unknown as { servers: Map<string, LanguageServer>; failedDisposals: Set<LanguageServer> }
    internals.servers.set('server', server)
    await expect(manager.dispose()).rejects.toThrow(/cleanup failed/u)
    expect(internals.failedDisposals.has(server)).toBe(true)
    expect(server.dispose).toHaveBeenCalled()
  })
})
