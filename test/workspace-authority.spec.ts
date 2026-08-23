import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { FsTargetKey, FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { resolveWorkspaceEntry, revalidateWorkspaceTarget } from '../src/services/workspace-authority.js'

const root: FsTarget = { targetKey: FsTargetKey('root'), displayPath: '/workspace' }
const inside: FsTarget = { targetKey: FsTargetKey('inside'), displayPath: '/workspace/file.ts' }
const outside: FsTarget = { targetKey: FsTargetKey('outside'), displayPath: '/outside/secret.ts' }
const exec = {
  signal: new AbortController().signal,
  agent: { session: { id: 'session-a', header: { cwd: '/workspace' } } },
} as unknown as ToolRunContext

function fakeContext(input: { lstatType?: 'file' | 'symlink'; resolved?: FsTarget; contained?: boolean } = {}) {
  const fs = {
    lstat: vi.fn(async () => ({ type: input.lstatType ?? 'file', version: FsVersion('v1'), size: 1 })),
    resolve: vi.fn(async (path: string) => path === '/workspace' ? root : input.resolved ?? inside),
    stat: vi.fn(async (target: FsTarget) => ({ type: target.targetKey === root.targetKey ? 'directory' : 'file', version: FsVersion('v1'), size: 1 })),
    contains: vi.fn(() => input.contained ?? true),
    processPath: vi.fn((target: FsTarget) => target.displayPath),
  }
  return { ctx: { fs } as unknown as Context, fs }
}

describe('workspace authority', () => {
  it('rejects an explicit final symlink before canonical resolution', async () => {
    const { ctx, fs } = fakeContext({ lstatType: 'symlink' })
    await expect(resolveWorkspaceEntry(ctx, exec, 'link.ts')).rejects.toThrow(/symbolic-link/u)
    expect(fs.resolve).toHaveBeenCalledTimes(1)
  })

  it('rejects canonical targets outside the session root', async () => {
    const { ctx } = fakeContext({ resolved: outside, contained: false })
    await expect(resolveWorkspaceEntry(ctx, exec, '../secret.ts')).rejects.toThrow(/escapes/u)
  })

  it('detects target identity changes during pre-write revalidation', async () => {
    const { ctx } = fakeContext({ resolved: outside, contained: true })
    await expect(revalidateWorkspaceTarget(ctx, exec, 'file.ts', inside)).rejects.toThrow(/identity changed/u)
  })
})
