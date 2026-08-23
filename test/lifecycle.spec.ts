import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Config, apply } from '../src/index.js'

describe('Cordis lifecycle ownership', () => {
  it('unregisters every tool and allows a clean reload', async () => {
    const active = new Set<string>()
    const names: string[] = []
    const cleanups: Array<() => unknown> = []
    const ctx = {
      fs: { sandboxMode: 'read-only' },
      tools: {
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
    mount()
    expect([...active].sort()).toEqual(['ast_grep', 'code_read', 'edit_ranges', 'lsp'])
    await Promise.allSettled(cleanups.splice(0).reverse().map(async cleanup => cleanup()))
    expect(active.size).toBe(0)
    mount()
    expect(names).toHaveLength(8)
    await Promise.allSettled(cleanups.splice(0).reverse().map(async cleanup => cleanup()))
    expect(active.size).toBe(0)
  })
})
