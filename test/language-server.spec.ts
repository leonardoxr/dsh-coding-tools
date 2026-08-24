import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { FsTargetKey, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Config } from '../src/config.js'
import { LanguageServer } from '../src/lsp/language-server.js'

function frame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value))
  return Buffer.concat([Buffer.from('Content-Length: ' + body.byteLength + '\r\n\r\n'), body])
}

describe('persistent language server lifecycle', () => {
  it('initializes, rejects server edits, and shares bounded disposal', async () => {
    const root: FsTarget = { targetKey: FsTargetKey('root'), displayPath: 'C:\\workspace' }
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const clientMessages: Array<Record<string, unknown>> = []
    let buffered = Buffer.alloc(0)
    stdin.on('data', chunk => {
      buffered = Buffer.concat([buffered, Buffer.from(chunk as Buffer)])
      while (true) {
        const split = buffered.indexOf('\r\n\r\n')
        if (split < 0) break
        const header = buffered.subarray(0, split).toString('ascii')
        const length = Number(/Content-Length: (\d+)/iu.exec(header)?.[1])
        if (!Number.isFinite(length) || buffered.byteLength < split + 4 + length) break
        const message = JSON.parse(buffered.subarray(split + 4, split + 4 + length).toString('utf8')) as Record<string, unknown>
        buffered = buffered.subarray(split + 4 + length)
        clientMessages.push(message)
        if (message.method === 'initialize') stdout.write(frame({ jsonrpc: '2.0', id: message.id, result: { capabilities: {} } }))
        if (message.method === 'shutdown') stdout.write(frame({ jsonrpc: '2.0', id: message.id, result: null }))
        if (message.method === 'initialized') stdout.write(frame({ jsonrpc: '2.0', id: 100, method: 'workspace/applyEdit', params: { edit: {} } }))
      }
    })
    let exit!: () => void
    const done = new Promise<{ exitCode: number; signal: null }>(resolve => { exit = () => resolve({ exitCode: 0, signal: null }) })
    let terminated = false
    const terminate = vi.fn(() => { terminated = true; exit() })
    const approval = vi.fn(async () => 'allowed-once' as const)
    const ctx = {
      fs: { processPath: () => 'C:\\workspace', fileUrl: (target: FsTarget) => 'file:///' + String(target.targetKey) },
      subprocess: {
        resolveExecutable: vi.fn(async (value: string) => value),
        spawn: vi.fn(() => ({
          stdin, stdout, stderr: undefined, done, collected: {}, terminate,
          waitForExit: vi.fn(async () => terminated),
        })),
      },
      approval: { request: approval },
      sandboxPolicy: { resolve: vi.fn(() => ({ mode: 'read-only', network: 'restricted' })) },
      sandbox: { confine: vi.fn((argv: string[]) => ({ argv, enforcement: process.platform === 'win32' ? 'partial' : 'full' })) },
    } as unknown as Context
    const all = Config({})
    all.lsp.maxOpenDocuments = 1
    all.lsp.maxDocumentBytes = 64
    const exec = {
      callId: 'call-lsp', signal: new AbortController().signal,
      agent: { session: { id: 'session-a', header: { cwd: 'C:\\workspace' } } },
    } as unknown as ToolRunContext
    const lifecycle = new AbortController()
    const server = await LanguageServer.start({
      ctx, exec, profile: 'fake', root, lifecycleSignal: lifecycle.signal, config: all.lsp,
      approvalRequired: true, allowWindowsPartialReadOnlyProcessConfinement: true,
      serverConfig: { command: 'C:\\fake\\server.exe', args: [], extensions: ['.ts'], languageId: 'typescript', env: {} },
      onIdle: vi.fn(), onFatal: vi.fn(),
    })
    await new Promise(resolve => setImmediate(resolve))
    const editResponse = clientMessages.find(message => message.id === 100)
    expect(editResponse?.result).toMatchObject({ applied: false })
    expect(String(approval.mock.calls[0]?.[0]?.reason)).toContain('Lifetime: persistent')
    if (process.platform === 'win32') {
      expect(String(approval.mock.calls[0]?.[0]?.reason)).toContain('SECURITY WARNING')
      expect(String(approval.mock.calls[0]?.[0]?.reason)).toContain('FAT-class targets outside granted roots remain writable')
    }
    const firstTarget: FsTarget = { targetKey: FsTargetKey('first'), displayPath: 'C:\\workspace\\first.ts' }
    const secondTarget: FsTarget = { targetKey: FsTargetKey('second'), displayPath: 'C:\\workspace\\second.ts' }
    await server.syncDocument({ target: firstTarget, text: 'const first = 1', digest: 'first' })
    await server.syncDocument({ target: secondTarget, text: 'const second = 2', digest: 'second' })
    expect(clientMessages.some(message => message.method === 'textDocument/didClose')).toBe(true)
    const first = server.dispose()
    expect(server.dispose()).toBe(first)
    await first
    expect(terminate).toHaveBeenCalled()
  })

  it('never spawns an LSP server under partial enforcement without the explicit opt-in', async () => {
    const root: FsTarget = { targetKey: FsTargetKey('root'), displayPath: 'C:\\workspace' }
    const spawn = vi.fn()
    const ctx = {
      fs: { processPath: () => 'C:\\workspace', fileUrl: () => 'file:///C:/workspace' },
      subprocess: { resolveExecutable: vi.fn(async (value: string) => value), spawn },
      approval: { request: vi.fn() },
      sandboxPolicy: { resolve: vi.fn(() => ({ mode: 'read-only', network: 'restricted' })) },
      sandbox: { confine: vi.fn((argv: string[]) => ({ argv, enforcement: 'partial' })) },
    } as unknown as Context
    const all = Config({})
    const exec = {
      callId: 'call-lsp-partial-denied', signal: new AbortController().signal,
      agent: { session: { id: 'session-a', header: { cwd: 'C:\\workspace' } } },
    } as unknown as ToolRunContext
    await expect(LanguageServer.start({
      ctx, exec, profile: 'fake', root,
      serverConfig: { command: 'C:\\fake\\server.exe', args: [], extensions: ['.ts'], languageId: 'typescript', env: {} },
      config: all.lsp,
      approvalRequired: false, allowWindowsPartialReadOnlyProcessConfinement: false,
      lifecycleSignal: new AbortController().signal,
      onIdle: vi.fn(), onFatal: vi.fn(),
    })).rejects.toThrow(/requires full read-only process confinement/u)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('surfaces non-quiescence when startup protocol pipes are missing', async () => {
    const root: FsTarget = { targetKey: FsTargetKey('root'), displayPath: 'C:\\workspace' }
    const terminate = vi.fn()
    const waitForExit = vi.fn(async () => false)
    const handle = {
      stdin: undefined, stdout: undefined, stderr: undefined,
      done: new Promise<never>(() => undefined),
      collected: {}, terminate, waitForExit,
    }
    const ctx = {
      fs: { processPath: () => 'C:\\workspace', fileUrl: () => 'file:///C:/workspace' },
      subprocess: {
        resolveExecutable: vi.fn(async (value: string) => value),
        spawn: vi.fn(() => handle),
      },
      approval: { request: vi.fn(async () => 'allowed-once') },
      sandboxPolicy: { resolve: vi.fn(() => ({ mode: 'read-only', network: 'restricted' })) },
      sandbox: { confine: vi.fn((argv: string[]) => ({ argv, enforcement: 'full' })) },
    } as unknown as Context
    const all = Config({})
    const exec = {
      callId: 'call-missing-pipes', signal: new AbortController().signal,
      agent: { session: { id: 'session-a', header: { cwd: 'C:\\workspace' } } },
    } as unknown as ToolRunContext
    await expect(LanguageServer.start({
      ctx, exec, profile: 'fake', root,
      serverConfig: { command: 'C:\\fake\\server.exe', args: [], extensions: ['.ts'], languageId: 'typescript', env: {} },
      config: all.lsp,
      approvalRequired: true, allowWindowsPartialReadOnlyProcessConfinement: false,
      lifecycleSignal: new AbortController().signal,
      onIdle: vi.fn(), onFatal: vi.fn(),
    })).rejects.toThrow(/did not quiesce/iu)
    expect(terminate).toHaveBeenCalledTimes(2)
    expect(waitForExit).toHaveBeenCalledTimes(2)
  })
})
