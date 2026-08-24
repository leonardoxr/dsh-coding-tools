import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-spill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import { applyAstGrepTool } from './ast/ast-grep-tool.js'
import { Config, assertConfig, type Config as PluginConfig } from './config.js'
import { applyCodeReadTool } from './edit/code-read-tool.js'
import { applyEditRangesTool } from './edit/edit-ranges-tool.js'
import { ObservationStore } from './edit/observations.js'
import { LspManager } from './lsp/lsp-manager.js'
import { applyLspTool } from './lsp/lsp-tool.js'
import { ToolGeneration, type AsyncDisposer, type ToolLifecycleSink } from './services/tool-generation.js'

export const name = 'dsh-coding-tools'
export const SETTINGS_NAMESPACE = settingsNamespace('coding-tools')
export const inject = ['tools', 'fs', 'sandboxPolicy', 'sandbox', 'approval', 'spillStore', 'subprocess', 'settings'] as const
export { Config }

interface MountedToolRuntime {
  beginClose(): void
  unregister(): Promise<void>
  disposeResources(): Promise<void>
  dispose(): Promise<void>
}

async function disposeConcurrent(disposers: readonly AsyncDisposer[], label: string): Promise<void> {
  const pending = [...disposers].reverse().map(dispose => {
    try {
      return Promise.resolve(dispose())
    } catch (error) {
      return Promise.reject(error)
    }
  })
  const results = await Promise.allSettled(pending)
  const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
  if (errors.length > 0) throw new AggregateError(errors, label)
}

async function mountToolRuntime(ctx: Context, active: PluginConfig): Promise<MountedToolRuntime> {
  assertConfig(active)
  const generation = new ToolGeneration()
  const registrations: AsyncDisposer[] = []
  const resources: AsyncDisposer[] = []
  const mount: ToolLifecycleSink = {
    registration: dispose => registrations.push(dispose),
    resource: dispose => resources.push(dispose),
  }
  const observations = new ObservationStore(active.codeRead.snapshotMaxBytes, active.maxCursors * 4, active.cursorTtlMs)
  resources.push(() => observations.clear())

  const unregister = () => disposeConcurrent(registrations, 'coding-tools registration cleanup failed')
  const disposeResources = async () => {
    try {
      await disposeConcurrent(resources, 'coding-tools resource cleanup failed')
    } catch {
      // Retry every idempotent resource after active calls settle; the final sweep is authoritative.
    }
    await generation.drain()
    await disposeConcurrent(resources, 'coding-tools final resource cleanup failed')
  }

  try {
    if (active.codeRead.enabled) {
      registrations.push(applyCodeReadTool(ctx, active.codeRead, active.inlineMaxBytes, observations, generation))
    }
    if (active.ast.grepEnabled) {
      applyAstGrepTool(
        ctx,
        active.ast,
        active.inlineMaxBytes,
        active.cursorTtlMs,
        active.maxCursors,
        active.approvals.processStart,
        active.processPolicy.allowWindowsPartialReadOnlyProcessConfinement,
        generation,
        mount,
      )
    }

    const lspManager = active.lsp.enabled
      ? new LspManager(ctx, active.lsp, active.approvals.processStart, active.processPolicy.allowWindowsPartialReadOnlyProcessConfinement)
      : undefined
    if (lspManager !== undefined) {
      resources.push(() => lspManager.dispose())
      applyLspTool(
        ctx,
        active.lsp,
        active.inlineMaxBytes,
        active.cursorTtlMs,
        active.maxCursors,
        lspManager,
        generation,
        mount,
      )
    }

    if (active.versionedEdit.enabled) {
      registrations.push(applyEditRangesTool(
        ctx,
        active.versionedEdit,
        active.codeRead,
        active.inlineMaxBytes,
        observations,
        lspManager === undefined ? undefined : input => lspManager.diagnosticsAfterWrite(input),
        active.approvals.editRanges,
        generation,
      ))
    }
  } catch (error) {
    generation.beginClose()
    const cleanupErrors: unknown[] = []
    try {
      await unregister()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    try {
      await disposeResources()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'coding-tools runtime mount and rollback failed')
    }
    throw error
  }

  return {
    beginClose: () => generation.beginClose(),
    unregister,
    disposeResources,
    async dispose() {
      generation.beginClose()
      const errors: unknown[] = []
      try {
        await unregister()
      } catch (error) {
        errors.push(error)
      }
      try {
        await disposeResources()
      } catch (error) {
        errors.push(error)
      }
      if (errors.length > 0) throw new AggregateError(errors, 'coding-tools generation cleanup failed')
    },
  }
}

export async function apply(ctx: Context, config: PluginConfig): Promise<void> {
  assertConfig(config)
  const settings = ctx.settings.register(SETTINGS_NAMESPACE, Config, {
    base: config,
    applies: 'live',
    validate: assertConfig,
  })
  const initial = settings.get()
  assertConfig(initial)

  const toolNames = new Set(['code_read', 'edit_ranges', 'ast_grep', 'lsp'])
  let transitioning = true
  let stopped = false
  ctx.effect(() => ctx.tools.guard(execution => {
    if (!toolNames.has(execution.name)) return undefined
    return transitioning || stopped ? 'coding-tools configuration is changing; retry on the next turn' : undefined
  }), 'dsh-coding-tools.live-guard')

  let runtime: MountedToolRuntime | undefined = await mountToolRuntime(ctx, initial)
  const owned = new Set<MountedToolRuntime>([runtime])
  transitioning = false

  try {
    ctx.effect(() => {
      let currentUpdate: Promise<void> | undefined

      const reconfigure = async (next: PluginConfig): Promise<void> => {
        transitioning = true
        const previous = runtime
        if (previous !== undefined) {
          previous.beginClose()
          await previous.unregister()
        }
        if (stopped) {
          if (previous !== undefined) {
            await previous.disposeResources()
            owned.delete(previous)
            if (runtime === previous) runtime = undefined
          }
          return
        }

        let candidate: MountedToolRuntime
        try {
          candidate = await mountToolRuntime(ctx, next)
          owned.add(candidate)
        } catch (error) {
          if (previous !== undefined) {
            try {
              await previous.disposeResources()
              owned.delete(previous)
              if (runtime === previous) runtime = undefined
            } catch (cleanupError) {
              throw new AggregateError([error, cleanupError], 'coding-tools failed activation and old-generation cleanup failed')
            }
          }
          throw error
        }

        if (stopped) {
          const results = await Promise.allSettled([
            candidate.dispose(),
            ...(previous === undefined ? [] : [previous.disposeResources()]),
          ])
          if (results[0]?.status === 'fulfilled') owned.delete(candidate)
          if (previous !== undefined && results[1]?.status === 'fulfilled') {
            owned.delete(previous)
            if (runtime === previous) runtime = undefined
          }
          const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
          if (errors.length > 0) throw new AggregateError(errors, 'coding-tools cleanup failed during unload')
          return
        }

        if (previous !== undefined) {
          try {
            await previous.disposeResources()
            owned.delete(previous)
            if (runtime === previous) runtime = undefined
          } catch (cleanupError) {
            try {
              await candidate.dispose()
              owned.delete(candidate)
            } catch (candidateError) {
              throw new AggregateError([cleanupError, candidateError], 'coding-tools old and candidate cleanup failed')
            }
            throw cleanupError
          }
        }
        if (stopped) {
          await candidate.dispose()
          owned.delete(candidate)
          return
        }
        runtime = candidate
        transitioning = false
      }

      const unwatch = settings.watch((next) => {
        const update = reconfigure(next)
        currentUpdate = update
        return update.finally(() => {
          if (currentUpdate === update) currentUpdate = undefined
        })
      })

      return async () => {
        stopped = true
        transitioning = true
        unwatch()
        const errors: unknown[] = []
        if (currentUpdate !== undefined) {
          try {
            await currentUpdate
          } catch {
            // Settings already contains and logs watcher failures; cleanup below retries every retained runtime.
          }
        }
        runtime = undefined
        for (const mounted of [...owned]) {
          try {
            await mounted.dispose()
            owned.delete(mounted)
          } catch (error) {
            errors.push(error)
          }
        }
        if (errors.length > 0) throw new AggregateError(errors, 'coding-tools live runtime disposal failed')
      }
    }, 'dsh-coding-tools.live-runtime')
  } catch (error) {
    await runtime.dispose()
    owned.delete(runtime)
    throw error
  }
}
