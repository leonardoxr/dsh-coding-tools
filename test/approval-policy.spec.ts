import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { resolveMutationPolicy } from '../src/edit/edit-ranges-tool.js'
import { acceptsReadOnlyConfinement, approveReadOnlyProcess } from '../src/services/process-authority.js'

const exec = {
  callId: 'call-policy',
  signal: new AbortController().signal,
  agent: { session: { id: 'session-policy', header: { cwd: '/workspace' } } },
} as unknown as ToolRunContext

describe('read-only confinement decision', () => {
  it('accepts only full read-only or explicitly opted-in Windows partial read-only enforcement', () => {
    const enforcements: unknown[] = ['full', 'partial', 'none', undefined, 'FULL', { enforcement: 'full' }]
    const platforms: NodeJS.Platform[] = ['win32', 'linux', 'darwin']
    const modes = ['read-only', 'workspace-write', 'danger-full-access']
    for (const enforcement of enforcements) {
      for (const platform of platforms) {
        for (const policyMode of modes) {
          for (const optedIn of [false, true]) {
            const expected = policyMode === 'read-only'
              && (enforcement === 'full' || (enforcement === 'partial' && platform === 'win32' && optedIn))
            expect(acceptsReadOnlyConfinement({
              enforcement,
              allowWindowsPartialReadOnlyProcessConfinement: optedIn,
              policyMode,
              platform,
            }), JSON.stringify({ enforcement, platform, policyMode, optedIn })).toBe(expected)
          }
        }
      }
    }
  })
})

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

  it('allows reported partial confinement only through the explicit native Windows opt-in', async () => {
    if (process.platform !== 'win32') return
    const request = vi.fn(async () => { throw new Error('approval must not be requested') })
    const confine = vi.fn((argv: string[], policy: { mode: string }) => ({ argv: ['partial', ...argv], enforcement: 'partial' as const, policy }))
    const ctx = {
      approval: { request },
      subprocess: { resolveExecutable: vi.fn(async (value: string) => value) },
      sandboxPolicy: { resolve: vi.fn(() => ({ mode: 'read-only', network: 'restricted' })) },
      sandbox: { confine },
    } as unknown as Context

    const base = {
      toolName: 'lsp', executable: 'C:\\trusted\\clangd.exe', args: [], cwd: 'C:\\workspace', env: {},
      reason: 'semantic query', timeoutMs: 1_000, maxOutputBytes: 4_096, approvalRequired: false,
    }
    await expect(approveReadOnlyProcess(ctx, exec, base)).rejects.toThrow(/requires full read-only process confinement/u)
    const plan = await approveReadOnlyProcess(ctx, exec, { ...base, allowWindowsPartialReadOnlyProcessConfinement: true })
    expect(plan.confinement).toBe('partial')
    expect(plan.argv[0]).toBe('partial')
    expect(confine).toHaveBeenLastCalledWith(expect.any(Array), expect.objectContaining({ mode: 'read-only' }))
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects a writable resolved policy before confinement even with the Windows opt-in', async () => {
    const confine = vi.fn((argv: string[]) => ({ argv, enforcement: 'partial' as const }))
    const ctx = {
      approval: { request: vi.fn() },
      subprocess: { resolveExecutable: vi.fn(async (value: string) => value) },
      sandboxPolicy: { resolve: vi.fn(() => ({ mode: 'workspace-write', network: 'restricted' })) },
      sandbox: { confine },
    } as unknown as Context
    await expect(approveReadOnlyProcess(ctx, exec, {
      toolName: 'lsp', executable: 'C:\\trusted\\clangd.exe', args: [], cwd: 'C:\\workspace', env: {},
      reason: 'semantic query', timeoutMs: 1_000, maxOutputBytes: 4_096, approvalRequired: false,
      allowWindowsPartialReadOnlyProcessConfinement: true,
    })).rejects.toThrow(/could not force read-only process policy/u)
    expect(confine).not.toHaveBeenCalled()
  })

  it('does not let the confinement opt-in bypass process-start approval', async () => {
    const request = vi.fn(async () => 'denied' as const)
    const ctx = {
      approval: { request },
      subprocess: { resolveExecutable: vi.fn(async (value: string) => value) },
      sandboxPolicy: { resolve: vi.fn(() => ({ mode: 'read-only', network: 'restricted' })) },
      sandbox: { confine: vi.fn((argv: string[]) => ({ argv, enforcement: 'full' as const })) },
    } as unknown as Context
    await expect(approveReadOnlyProcess(ctx, exec, {
      toolName: 'lsp', executable: 'C:\\trusted\\clangd.exe', args: [], cwd: 'C:\\workspace', env: {},
      reason: 'semantic query', timeoutMs: 1_000, maxOutputBytes: 4_096, approvalRequired: true,
      allowWindowsPartialReadOnlyProcessConfinement: true,
    })).rejects.toThrow(/approval was not granted/iu)
    expect(request).toHaveBeenCalledOnce()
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
