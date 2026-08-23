import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { resolveMutationPolicy } from '../src/edit/edit-ranges-tool.js'

const exec = {
  callId: 'call-1',
  signal: new AbortController().signal,
  agent: { session: { id: 'session-a', header: { cwd: '/workspace' } } },
} as unknown as ToolRunContext

function context(mode: 'read-only' | 'workspace-write', sandboxMode?: 'read-only' | 'workspace-write') {
  const request = vi.fn(async () => 'allowed-once' as const)
  const resolve = vi.fn((input: { mode?: string }) => ({ mode: input.mode ?? mode, network: 'restricted' }))
  return {
    ctx: { fs: { sandboxMode }, approval: { request }, sandboxPolicy: { resolve } } as unknown as Context,
    request,
    resolve,
  }
}

describe('edit mutation policy', () => {
  it('fails before approval or write under read-only policy without escalation, even for bare fs', async () => {
    const state = context('read-only')
    await expect(resolveMutationPolicy(state.ctx, exec, { approvalReason: 'edit' })).rejects.toThrow(/sandbox: file access denied under read-only mode/u)
    expect(state.request).not.toHaveBeenCalled()
  })

  it('rejects escalation when the mounted filesystem cannot enforce policy', async () => {
    const state = context('read-only')
    await expect(resolveMutationPolicy(state.ctx, exec, {
      sandboxPermissions: 'workspace-write',
      justification: 'Need to modify the exact observed workspace file.',
      approvalReason: 'edit',
    })).rejects.toThrow(/does not enforce sandbox policy/u)
    expect(state.request).not.toHaveBeenCalled()
  })

  it('retains one-call escalation approval when ordinary edit approval is disabled', async () => {
    const state = context('read-only', 'read-only')
    const policy = await resolveMutationPolicy(state.ctx, exec, {
      sandboxPermissions: 'workspace-write',
      justification: 'Need to modify the exact observed workspace file.',
      approvalReason: 'edit',
      approvalRequired: false,
    })
    expect(state.request).toHaveBeenCalledOnce()
    expect(policy.mode).toBe('workspace-write')
  })

  it('uses standard one-call escalation and stamps the granted policy', async () => {
    const state = context('read-only', 'read-only')
    const policy = await resolveMutationPolicy(state.ctx, exec, {
      sandboxPermissions: 'workspace-write',
      justification: 'Need to modify the exact observed workspace file.',
      approvalReason: 'edit',
    })
    expect(state.request).toHaveBeenCalledOnce()
    expect(policy.mode).toBe('workspace-write')
    expect(state.resolve).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'workspace-write' }))
  })
})
