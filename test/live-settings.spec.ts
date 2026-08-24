import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { FsTargetKey, FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Config, apply } from '../src/index.js'
import { ToolGeneration } from '../src/services/tool-generation.js'

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

function harness(initial = Config({})) {
  let value = initial
  let watcher: ((next: typeof value, previous: typeof value) => void | Promise<void>) | undefined
  let tail = Promise.resolve()
  let applies: string | undefined
  let rejectRegistration: string | undefined
  let heldUnregister: string | undefined
  let releaseUnregister: (() => void) | undefined
  let unregisterBarrier: Promise<void> | undefined
  let readBarrier: Promise<void> | undefined
  let releaseRead: (() => void) | undefined
  let readStarted = false
  const root: FsTarget = { targetKey: FsTargetKey('root'), displayPath: 'C:\\workspace' }
  const file: FsTarget = { targetKey: FsTargetKey('file'), displayPath: 'C:\\workspace\\sample.ts' }
  const definitions = new Map<string, ToolDefinition>()
  const effects: Array<() => Promise<void>> = []
  const guards: Array<(execution: { name: string }) => string | undefined> = []
  const watcherFailures: unknown[] = []

  const ctx = {
    fs: {
      sandboxMode: 'workspace-write',
      resolve: async (path: string) => path === 'C:\\workspace' ? root : file,
      lstat: async () => ({ type: 'file', version: FsVersion('v1'), size: 15 }),
      stat: async (target: FsTarget) => ({ type: target.targetKey === root.targetKey ? 'directory' : 'file', version: FsVersion('v1'), size: 15 }),
      contains: () => true,
      readBytes: async () => {
        readStarted = true
        await readBarrier
        return Buffer.from('const value = 1')
      },
    },
    settings: {
      register(_namespace: unknown, _schema: unknown, options: { applies?: string }) {
        applies = options.applies
        return {
          get: () => value,
          watch(callback: typeof watcher) {
            watcher = callback
            return () => { if (watcher === callback) watcher = undefined }
          },
        }
      },
    },
    tools: {
      register(definition: ToolDefinition) {
        if (definition.name === rejectRegistration) throw new Error('synthetic registration failure: ' + definition.name)
        if (definitions.has(definition.name)) throw new Error('duplicate tool: ' + definition.name)
        definitions.set(definition.name, definition)
        return async () => {
          if (definitions.get(definition.name) !== definition) return false
          definitions.delete(definition.name)
          if (heldUnregister === definition.name) await unregisterBarrier
          return true
        }
      },
      guard(callback: (execution: { name: string }) => string | undefined) {
        guards.push(callback)
        return () => {
          const index = guards.indexOf(callback)
          if (index >= 0) guards.splice(index, 1)
          return index >= 0
        }
      },
    },
    effect(execute: () => unknown) {
      let disposed = false
      const result = execute()
      const ready = Promise.resolve(result).then(value => typeof value === 'function' ? value as () => unknown : () => undefined)
      const dispose = async () => {
        if (disposed) return
        disposed = true
        const cleanup = await ready
        await cleanup()
      }
      effects.push(dispose)
      return dispose
    },
  } as unknown as Context

  return {
    ctx,
    definitions,
    guards,
    watcherFailures,
    get applies() { return applies },
    reject(name: string | undefined) { rejectRegistration = name },
    get readStarted() { return readStarted },
    holdRead(): () => void {
      readBarrier = new Promise<void>(resolve => { releaseRead = resolve })
      return () => {
        releaseRead?.()
        releaseRead = undefined
        readBarrier = undefined
      }
    },
    holdUnregister(name: string): () => void {
      heldUnregister = name
      unregisterBarrier = new Promise<void>(resolve => { releaseUnregister = resolve })
      return () => {
        heldUnregister = undefined
        releaseUnregister?.()
        releaseUnregister = undefined
      }
    },
    async publish(next: typeof value): Promise<void> {
      const previous = value
      value = next
      const callback = watcher
      const publication = tail.then(async () => { await callback?.(next, previous) })
      tail = publication.catch(error => { watcherFailures.push(error) })
      return tail
    },
    async dispose(): Promise<void> {
      for (const dispose of [...effects].reverse()) await dispose()
    },
  }
}

describe('live coding-tools Settings', () => {
  it('adds and removes exact tool registrations without restart', async () => {
    const state = harness()
    await apply(state.ctx, Config({}))
    await flush()

    expect(state.applies).toBe('live')
    expect([...state.definitions.keys()].sort()).toEqual(['ast_grep', 'code_read', 'edit_ranges', 'lsp'])

    await state.publish(Config({
      versionedEdit: { enabled: false },
      ast: { grepEnabled: false },
      lsp: { enabled: false },
    }))
    expect([...state.definitions.keys()]).toEqual(['code_read'])

    await state.publish(Config({
      codeRead: { enabled: false },
      versionedEdit: { enabled: false },
      ast: { grepEnabled: false },
      lsp: { enabled: false },
    }))
    expect(state.definitions.size).toBe(0)

    await state.publish(Config({}))
    expect([...state.definitions.keys()].sort()).toEqual(['ast_grep', 'code_read', 'edit_ranges', 'lsp'])
    await state.dispose()
    expect(state.definitions.size).toBe(0)
  })

  it('replaces the complete generation when Windows confinement policy changes', async () => {
    const state = harness()
    await apply(state.ctx, Config({}))
    await flush()
    const previousAst = state.definitions.get('ast_grep')
    const previousLsp = state.definitions.get('lsp')

    await state.publish(Config({
      processPolicy: { allowWindowsPartialReadOnlyProcessConfinement: true },
    }))

    expect(state.definitions.get('ast_grep')).toBeDefined()
    expect(state.definitions.get('ast_grep')).not.toBe(previousAst)
    expect(state.definitions.get('lsp')).toBeDefined()
    expect(state.definitions.get('lsp')).not.toBe(previousLsp)
    await state.dispose()
  })

  it('rejects plugin startup when the initial generation cannot register', async () => {
    const state = harness()
    state.reject('ast_grep')
    await expect(apply(state.ctx, Config({}))).rejects.toThrow(/synthetic registration failure/u)
    expect(state.definitions.size).toBe(0)
    await state.dispose()
    expect(state.guards).toHaveLength(0)
  })

  it('serializes rapid commits and leaves the final generation active', async () => {
    const state = harness()
    await apply(state.ctx, Config({}))
    await flush()

    const first = state.publish(Config({ versionedEdit: { enabled: false }, ast: { grepEnabled: false }, lsp: { enabled: false } }))
    const second = state.publish(Config({}))
    await Promise.all([first, second])
    expect([...state.definitions.keys()].sort()).toEqual(['ast_grep', 'code_read', 'edit_ranges', 'lsp'])
    await state.dispose()
  })

  it('registers candidate schemas before waiting for old calls to drain', async () => {
    const state = harness()
    await apply(state.ctx, Config({}))
    const previous = state.definitions.get('code_read')!
    const release = state.holdRead()
    const exec = {
      callId: 'call-read',
      signal: new AbortController().signal,
      agent: { session: { id: 'session-a', header: { cwd: 'C:\\workspace' } } },
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext
    const call = previous.execute({ file: 'sample.ts' }, exec)
    await flush()
    expect(state.readStarted).toBe(true)

    const update = state.publish(Config({ approvals: { editRanges: false, processStart: false } }))
    await flush()
    expect(state.definitions.get('code_read')).not.toBe(previous)
    expect([...state.definitions.keys()].sort()).toEqual(['ast_grep', 'code_read', 'edit_ranges', 'lsp'])

    release()
    await expect(call).rejects.toThrow(/cancelled|configuration changed/u)
    await update
    await state.dispose()
  })

  it('does not reactivate tools when unload overlaps a transition', async () => {
    const initial = Config({ versionedEdit: { enabled: false }, ast: { grepEnabled: false }, lsp: { enabled: false } })
    const state = harness(initial)
    await apply(state.ctx, initial)
    await flush()

    const release = state.holdUnregister('code_read')
    const update = state.publish(Config({ codeRead: { enabled: false }, versionedEdit: { enabled: false }, ast: { grepEnabled: false }, lsp: { enabled: false } }))
    await flush()
    expect(state.definitions.size).toBe(0)
    const unloading = state.dispose()
    await flush()
    release()
    await Promise.all([update, unloading])
    expect(state.definitions.size).toBe(0)
    expect(state.guards).toHaveLength(0)
  })

  it('fails closed after activation failure and recovers on a later commit', async () => {
    const initial = Config({ versionedEdit: { enabled: false }, ast: { grepEnabled: false }, lsp: { enabled: false } })
    const state = harness(initial)
    await apply(state.ctx, initial)
    expect([...state.definitions.keys()]).toEqual(['code_read'])

    state.reject('ast_grep')
    await state.publish(Config({ versionedEdit: { enabled: false }, lsp: { enabled: false } }))
    expect(state.definitions.size).toBe(0)
    expect(state.watcherFailures).toHaveLength(1)
    expect(state.guards.every(guard => guard({ name: 'code_read' }) !== undefined)).toBe(true)

    state.reject(undefined)
    await state.publish(Config({ codeRead: { enabled: false }, versionedEdit: { enabled: false }, ast: { grepEnabled: false }, lsp: { enabled: false } }))
    expect(state.definitions.size).toBe(0)
    expect(state.guards.every(guard => guard({ name: 'code_read' }) === undefined)).toBe(true)
    await state.publish(initial)
    expect([...state.definitions.keys()]).toEqual(['code_read'])
    await state.dispose()
  })
})

describe('tool generation execution scope', () => {
  it('rejects a late read-only result even when the operation ignores abort', async () => {
    const generation = new ToolGeneration()
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    const exec = {
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext

    const call = generation.run(exec, async () => {
      await barrier
      return 'stale success'
    })
    generation.beginClose()
    release()
    await generation.drain()
    await expect(call).rejects.toThrow(/cancelled|configuration changed/u)
  })

  it('preserves a mutation result that may represent an already committed write', async () => {
    const generation = new ToolGeneration()
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    const exec = {
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext

    const call = generation.run(exec, async () => {
      await barrier
      return { applied: true }
    }, { preserveResultAfterAbort: true })
    generation.beginClose()
    release()
    await expect(call).resolves.toEqual({ applied: true })
    await generation.drain()
  })

  it('cancels and drains an accepted call before disposal completes', async () => {
    const generation = new ToolGeneration()
    let observedSignal: AbortSignal | undefined
    const exec = {
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext

    const call = generation.run(exec, async scoped => {
      observedSignal = scoped.signal
      await new Promise<void>((_resolve, reject) => scoped.signal.addEventListener('abort', () => reject(scoped.signal.reason), { once: true }))
      return 'unreachable'
    })
    await flush()
    generation.beginClose()
    await generation.drain()

    expect(observedSignal?.aborted).toBe(true)
    await expect(call).rejects.toThrow(/cancelled|configuration changed/u)
    await expect(generation.run(exec, async () => 'late')).rejects.toThrow(/retry with the current tool set/u)
  })
})
