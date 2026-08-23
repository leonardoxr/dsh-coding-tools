import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Config, apply } from '../src/index.js'

describe('Cordis lifecycle ownership', () => {
  it('unregisters every tool and allows a clean reload', async () => {
    const active = new Set<string>()
    const names: string[] = []
    const cleanups: Array<() => unknown> = []
    const settingsRegistrations: Array<{ ns: string; applies?: string }> = []
    const ctx = {
      fs: { sandboxMode: 'read-only' },
      settings: {
        register(ns: string, _schema: unknown, options: { base: unknown; applies?: string }) {
          settingsRegistrations.push({ ns, applies: options.applies })
          return { get: () => options.base, watch: () => () => {} }
        },
      },
      tools: {
        guard: () => () => {},
        register(definition: { name: string }) {
          if (active.has(definition.name)) throw new Error('duplicate ' + definition.name)
          active.add(definition.name)
          names.push(definition.name)
          return () => active.delete(definition.name)
        },
      },
      effect(callback: () => unknown) {
        const cleanup = callback()
        if (typeof cleanup === 'function') cleanups.push(cleanup as () => unknown)
        return cleanup
      },
    } as unknown as Context

    const mount = () => apply(ctx, Config({}))
    await mount()
    expect([...active].sort()).toEqual(['ast_grep', 'code_read', 'edit_ranges', 'lsp'])
    expect(settingsRegistrations[0]).toEqual({ ns: 'coding-tools', applies: 'live' })
    await Promise.allSettled(cleanups.splice(0).reverse().map(async cleanup => cleanup()))
    expect(active.size).toBe(0)
    await mount()
    expect(names).toHaveLength(8)
    await Promise.allSettled(cleanups.splice(0).reverse().map(async cleanup => cleanup()))
    expect(active.size).toBe(0)
  })

  it('mounts only tools enabled by the resolved Settings UI section', async () => {
    const active = new Set<string>()
    const base = Config({})
    const selected = {
      ...base,
      versionedEdit: { ...base.versionedEdit, enabled: false },
      ast: { ...base.ast, grepEnabled: false },
      lsp: { ...base.lsp, enabled: false },
    }
    const ctx = {
      fs: { sandboxMode: 'read-only' },
      settings: { register: () => ({ get: () => selected, watch: () => () => {} }) },
      tools: { guard: () => () => {}, register(definition: { name: string }) { active.add(definition.name); return () => active.delete(definition.name) } },
      effect(callback: () => unknown) { return callback() },
    } as unknown as Context
    await apply(ctx, base)
    expect([...active]).toEqual(['code_read'])
  })
})
