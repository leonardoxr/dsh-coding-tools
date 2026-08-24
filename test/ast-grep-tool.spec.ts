import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { FsTargetKey, FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Config } from '../src/config.js'
import { applyAstGrepTool, parseMatch, terminateAndConfirm, withAbort } from '../src/ast/ast-grep-tool.js'

const workspacePath = process.platform === 'win32' ? 'C:\\workspace' : '/workspace'
const samplePath = process.platform === 'win32' ? 'C:\\workspace\\sample.ts' : '/workspace/sample.ts'
const astGrepPath = process.platform === 'win32' ? 'C:\\fake\\ast-grep.exe' : '/fake/ast-grep'
const root: FsTarget = { targetKey: FsTargetKey('root'), displayPath: workspacePath }
const file: FsTarget = { targetKey: FsTargetKey('file'), displayPath: samplePath }

describe('ast_grep immutable snapshot execution', () => {
  it('feeds provider-read bytes over stdin and never passes the workspace path to ast-grep', async () => {
    let definition: { execute(args: unknown, exec: ToolRunContext): Promise<unknown> } | undefined
    let spawnOptions: { argv: string[] } | undefined
    const stdin = new PassThrough()
    const inputChunks: Buffer[] = []
    stdin.on('data', chunk => inputChunks.push(Buffer.from(chunk as Buffer)))
    const match = JSON.stringify({
      text: 'const answer = 42', file: 'STDIN', lines: 'const answer = 42',
      range: { start: { line: 0 }, end: { line: 0 } },
      metaVariables: { single: {}, multi: {}, transformed: {} },
    }) + '\n'
    const ctx = {
      effect(callback: () => unknown) { return callback() },
      tools: { register(value: typeof definition) { definition = value; return () => undefined } },
      fs: {
        lstat: vi.fn(async () => ({ type: 'file', version: FsVersion('v1'), size: 17 })),
        resolve: vi.fn(async (path: string) => path === workspacePath ? root : file),
        stat: vi.fn(async (target: FsTarget) => ({ type: target.targetKey === root.targetKey ? 'directory' : 'file', version: FsVersion('v1'), size: 17 })),
        contains: vi.fn(() => true),
        processPath: vi.fn((target: FsTarget) => target.displayPath),
        readBytes: vi.fn(async () => Buffer.from('const answer = 42')),
      },
      subprocess: {
        resolveExecutable: vi.fn(async (value: string) => value),
        spawn: vi.fn((options: { argv: string[] }) => {
          spawnOptions = options
          return {
            stdin, stdout: undefined, stderr: undefined,
            done: Promise.resolve({ exitCode: 0, signal: null }),
            collected: {
              stdout: { readFrom: () => ({ text: match, lossy: false }) },
              stderr: { readFrom: () => ({ text: '', lossy: false }) },
            },
            terminate: vi.fn(),
            waitForExit: vi.fn(async () => true),
          }
        }),
      },
      approval: { request: vi.fn(async () => 'allowed-once') },
      sandboxPolicy: { resolve: vi.fn(() => ({ mode: 'read-only', network: 'restricted' })) },
      sandbox: { confine: vi.fn((argv: string[]) => ({ argv, enforcement: process.platform === 'win32' ? 'partial' : 'full' })) },
    } as unknown as Context
    const config = Config({}).ast
    config.executable = astGrepPath
    const dispose = applyAstGrepTool(ctx, config, 8_192, 30_000, 4, true, true)
    const exec = {
      callId: 'call-ast', signal: new AbortController().signal,
      agent: { session: { id: 'session-a', header: { cwd: workspacePath } } },
    } as unknown as ToolRunContext
    const result = await definition!.execute({ pattern: 'const $A = $B', paths: ['sample.ts'], language: 'ts' }, exec) as { matches: unknown[] }
    expect(result.matches).toHaveLength(1)
    expect(Buffer.concat(inputChunks).toString('utf8')).toBe('const answer = 42')
    expect(spawnOptions!.argv).toContain('--stdin')
    expect(spawnOptions!.argv).not.toContain(file.displayPath)
    await dispose()
  })

  it('never spawns ast-grep under partial enforcement without the explicit opt-in', async () => {
    let definition: { execute(args: unknown, exec: ToolRunContext): Promise<unknown> } | undefined
    const spawn = vi.fn()
    const ctx = {
      effect(callback: () => unknown) { return callback() },
      tools: { register(value: typeof definition) { definition = value; return () => undefined } },
      fs: {
        lstat: vi.fn(async () => ({ type: 'file', version: FsVersion('v1'), size: 17 })),
        resolve: vi.fn(async (path: string) => path === workspacePath ? root : file),
        stat: vi.fn(async (target: FsTarget) => ({ type: target.targetKey === root.targetKey ? 'directory' : 'file', version: FsVersion('v1'), size: 17 })),
        contains: vi.fn(() => true),
        processPath: vi.fn((target: FsTarget) => target.displayPath),
        readBytes: vi.fn(async () => Buffer.from('const answer = 42')),
      },
      subprocess: { resolveExecutable: vi.fn(async (value: string) => value), spawn },
      approval: { request: vi.fn() },
      sandboxPolicy: { resolve: vi.fn(() => ({ mode: 'read-only', network: 'restricted' })) },
      sandbox: { confine: vi.fn((argv: string[]) => ({ argv, enforcement: 'partial' })) },
    } as unknown as Context
    const config = Config({}).ast
    config.executable = astGrepPath
    const dispose = applyAstGrepTool(ctx, config, 8_192, 30_000, 4, false, false)
    const exec = {
      callId: 'call-ast-partial-denied', signal: new AbortController().signal,
      agent: { session: { id: 'session-a', header: { cwd: workspacePath } } },
    } as unknown as ToolRunContext
    await expect(definition!.execute({ pattern: 'const $A = $B', paths: ['sample.ts'], language: 'ts' }, exec))
      .rejects.toThrow(/requires full read-only process confinement/u)
    expect(spawn).not.toHaveBeenCalled()
    await dispose()
  })

  it('unblocks never-settling work on lifecycle abort', async () => {
    const controller = new AbortController()
    const pending = withAbort(new Promise<never>(() => undefined), controller.signal)
    controller.abort(new Error('disposed'))
    await expect(pending).rejects.toThrow(/disposed/u)
  })

  it('retries termination and reports non-quiescent handles', async () => {
    const retrying = {
      terminate: vi.fn(),
      waitForExit: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
    } as unknown as Parameters<typeof terminateAndConfirm>[0]
    await expect(terminateAndConfirm(retrying)).resolves.toBe(true)
    expect(retrying.terminate).toHaveBeenCalledTimes(2)

    const stuck = {
      terminate: vi.fn(),
      waitForExit: vi.fn(async () => false),
    } as unknown as Parameters<typeof terminateAndConfirm>[0]
    await expect(terminateAndConfirm(stuck)).resolves.toBe(false)
    expect(stuck.terminate).toHaveBeenCalledTimes(2)
  })

  it('reports preview and capture normalization loss', () => {
    const single = Object.fromEntries(Array.from({ length: 9 }, (_, index) => ['C' + index, { text: '😀'.repeat(200) }]))
    const parsed = parseMatch(JSON.stringify({
      file: 'STDIN', range: { start: { line: 0 }, end: { line: 0 } }, lines: 'x'.repeat(3_000), metaVariables: { single },
    }), 'sample.ts')
    expect(parsed.previewTruncated).toBe(true)
    expect(parsed.captureValuesTruncated).toBe(8)
    expect(parsed.capturesOmitted).toBe(1)
    expect(Object.keys(parsed.match.captures)).toHaveLength(8)
  })
})
