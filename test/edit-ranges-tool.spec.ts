import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { FsTargetKey, FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Config } from '../src/config.js'
import { applyEditRangesTool } from '../src/edit/edit-ranges-tool.js'
import { ObservationStore } from '../src/edit/observations.js'
import { digestBytes } from '../src/edit/text-document.js'

const root: FsTarget = { targetKey: FsTargetKey('root'), displayPath: 'C:\\workspace' }
const file: FsTarget = { targetKey: FsTargetKey('file'), displayPath: 'C:\\workspace\\sample.ts' }

describe('edit_ranges publication boundary', () => {
  it('returns applied evidence when landed verification fails after commit', async () => {
    let definition: { execute(args: unknown, exec: ToolRunContext): Promise<unknown> } | undefined
    const source = Buffer.from('a\nb')
    let reads = 0
    const writeText = vi.fn(async () => ({ version: FsVersion('v2') }))
    const saveText = vi.fn(async () => ({ locator: 'spill:diff', retrievalHint: 'read spill' }))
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
        readBytes: vi.fn(async () => {
          reads += 1
          if (reads > 1) throw new Error('post-write read unavailable')
          return source
        }),
        writeText,
      },
      approval: { request: vi.fn(async () => 'allowed-once') },
      sandboxPolicy: { resolve: vi.fn((input: { mode?: string }) => ({ mode: input.mode ?? 'workspace-write', network: 'restricted' })) },
      waterfall: vi.fn(async () => ({ kind: 'replaceIfVersion', version: FsVersion('v1') })),
      emit: vi.fn(),
      spillStore: { saveText },
    } as unknown as Context
    const all = Config({})
    const observations = new ObservationStore(1_024)
    const version = digestBytes(source)
    observations.record({
      owner: 'session-a', target: file, version, providerVersion: FsVersion('v1'),
      interval: { start: 2, end: 2 }, snapshot: source,
    })
    const diagnosticsAfterWrite = vi.fn(async () => ({ available: true, complete: true, total: 0, errors: 0, warnings: 0, fresh: true }))
    applyEditRangesTool(ctx, all.versionedEdit, all.codeRead, all.inlineMaxBytes, observations, diagnosticsAfterWrite)
    const exec = {
      callId: 'call-edit', signal: new AbortController().signal,
      agent: { session: { id: 'session-a', header: { cwd: 'C:\\workspace' } } },
    } as unknown as ToolRunContext
    const result = await definition!.execute({
      file: 'sample.ts', version, edits: [{ kind: 'replace', startLine: 2, endLine: 2, replacement: 'B'.repeat(500) }],
    }, exec) as { applied: boolean; landedExact: boolean; intendedVersion: string; newVersion?: string; postWriteWarning?: string; diagnostics: { available: boolean; fresh: boolean }; resultBytes: number; resultTruncated: boolean; limitReasons: string[] }
    expect(writeText).toHaveBeenCalledOnce()
    expect(saveText).toHaveBeenCalledOnce()
    expect(saveText.mock.invocationCallOrder[0]).toBeLessThan(writeText.mock.invocationCallOrder[0]!)
    expect(result.applied).toBe(true)
    expect(result.landedExact).toBe(false)
    expect(result.intendedVersion).toBeTypeOf('string')
    expect(result.newVersion).toBeUndefined()
    expect(result.diagnostics).toMatchObject({ available: false, fresh: false })
    expect(diagnosticsAfterWrite).not.toHaveBeenCalled()
    expect(result.postWriteWarning).toMatch(/committed.*verification failed/u)
    expect(result.resultBytes).toBeLessThanOrEqual(all.inlineMaxBytes)
    expect(result.limitReasons).toEqual([...result.limitReasons].sort())
  })
})
