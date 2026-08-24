import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { FsTargetKey, FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Config } from '../src/config.js'
import { applyCodeReadTool } from '../src/edit/code-read-tool.js'
import { ObservationStore } from '../src/edit/observations.js'

const root: FsTarget = { targetKey: FsTargetKey('root'), displayPath: 'C:\\workspace' }
const file: FsTarget = { targetKey: FsTargetKey('file'), displayPath: 'C:\\workspace\\sample.ts' }

describe('code_read canonical visibility', () => {
  it('does not authorize an oversized line shown only as an unobserved preview', async () => {
    let definition: { execute(args: unknown, exec: ToolRunContext): Promise<unknown> } | undefined
    const source = Buffer.from('x'.repeat(5_000) + '\nnext')
    const ctx = {
      effect(callback: () => unknown) { return callback() },
      tools: { register(value: typeof definition) { definition = value; return () => undefined } },
      fs: {
        lstat: vi.fn(async () => ({ type: 'file', version: FsVersion('v1'), size: source.byteLength })),
        resolve: vi.fn(async (path: string) => path === 'C:\\workspace' ? root : file),
        stat: vi.fn(async (target: FsTarget) => ({
          type: target.targetKey === root.targetKey ? 'directory' : 'file', version: FsVersion('v1'), size: source.byteLength,
        })),
        contains: vi.fn(() => true),
        processPath: vi.fn((target: FsTarget) => target.displayPath),
        readBytes: vi.fn(async () => source),
      },
      emit: vi.fn(),
    } as unknown as Context
    const all = Config({})
    all.codeRead.maxBytes = 1_024
    const observations = new ObservationStore(16_384)
    applyCodeReadTool(ctx, all.codeRead, 1_024, observations)
    const exec = {
      callId: 'call-read', signal: new AbortController().signal,
      agent: { session: { id: 'session-a', header: { cwd: 'C:\\workspace' } } },
    } as unknown as ToolRunContext
    const result = await definition!.execute({ file: 'sample.ts', offset: 1, limit: 2 }, exec) as {
      version: string; lines: unknown[]; oversizedLine: number; nextOffset: number; pageBytes: number; maxResultBytes: number
    }
    expect(result.lines).toEqual([])
    expect(result.oversizedLine).toBe(1)
    expect(result.nextOffset).toBe(2)
    expect(result.pageBytes).toBeLessThanOrEqual(result.maxResultBytes)
    expect(ctx.emit).not.toHaveBeenCalled()
    expect(() => observations.require('session-a', file, result.version, [{ start: 1, end: 1 }], true)).toThrow(/not observed/u)
  })
})
