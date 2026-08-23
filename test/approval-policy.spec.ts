import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { resolveMutationPolicy } from '../src/edit/edit-ranges-tool.js'
import { approveReadOnlyProcess } from '../src/services/process-authority.js'

const exec = {
  callId: 'call-policy',
  signal: new AbortController().signal,
  agent: { session: { id: 'session-policy', header: { cwd: '/workspace' } } },
} as unknown as ToolRunContext

describe('operator-configurable approval policy', () => {
  it('skips edit approval while retaining workspace-write policy resolution', async () => {
    const request = vi.fn(async () => { throw new Error('approval must not be requested') })
    const resolve = vi.fn(() => ({ mode: 'workspace-write', network: 'restricted' }))
    const ctx = {
      fs: { sandboxMode: 'workspace-write' },
      approval: { request },
      sandboxPolicy: { resolve },
    } as unknown as Context

    const policy = await resolveMutationPolicy(ctx, exec, {
      approvalReason: 'exact-version edit',
      approvalRequired: false,
    })

    expect(request).not.toHaveBeenCalled()
    expect(resolve).toHaveBeenCalled()
    expect(resolve).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'workspace-write' }))
    expect(policy.mode).toBe('workspace-write')
  })

  it('skips process approval while retaining executable resolution and read-only confinement', async () => {
    const request = vi.fn(async () => { throw new Error('approval must not be requested') })
    const resolveExecutable = vi.fn(async (value: string) => value)
    const resolve = vi.fn(() => ({ mode: 'read-only', network: 'restricted' }))
    const confine = vi.fn((argv: string[]) => ({ argv: ['confined', ...argv], enforcement: 'full' as const }))
    const ctx = {
      approval: { request },
      subprocess: { resolveExecutable },
      sandboxPolicy: { resolve },
      sandbox: { confine },
    } as unknown as Context

    const plan = await approveReadOnlyProcess(ctx, exec, {
      toolName: 'ast_grep',
      executable: '/trusted/ast-grep',
      args: ['run', '--stdin'],
      cwd: '/workspace',
      env: {},
      reason: 'structural query',
      timeoutMs: 1_000,
      maxOutputBytes: 4_096,
      approvalRequired: false,
    })

    expect(request).not.toHaveBeenCalled()
    expect(resolveExecutable).toHaveBeenCalledOnce()
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ mode: 'read-only' }))
    expect(confine).toHaveBeenCalledOnce()
    expect(plan.argv[0]).toBe('confined')
  })

  it('still fails closed when read-only process confinement is unavailable', async () => {
    const request = vi.fn()
    const ctx = {
      approval: { request },
      subprocess: { resolveExecutable: vi.fn(async (value: string) => value) },
      sandboxPolicy: { resolve: vi.fn(() => ({ mode: 'read-only', network: 'restricted' })) },
      sandbox: { confine: vi.fn((argv: string[]) => ({ argv, enforcement: 'none' })) },
    } as unknown as Context

    await expect(approveReadOnlyProcess(ctx, exec, {
      toolName: 'lsp',
      executable: '/trusted/clangd',
      args: [],
      cwd: '/workspace',
      env: {},
      reason: 'semantic query',
      timeoutMs: 1_000,
      maxOutputBytes: 4_096,
      approvalRequired: false,
    })).rejects.toThrow(/requires full read-only process confinement/u)
    expect(request).not.toHaveBeenCalled()
  })
})
