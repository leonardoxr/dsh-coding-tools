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

export const name = 'dsh-coding-tools'
export const SETTINGS_NAMESPACE = settingsNamespace('coding-tools')
export const inject = ['tools', 'fs', 'sandboxPolicy', 'sandbox', 'approval', 'spillStore', 'subprocess', 'settings'] as const
export { Config }

export function apply(ctx: Context, config: PluginConfig): void {
  assertConfig(config)
  const settings = ctx.settings.register(SETTINGS_NAMESPACE, Config, {
    base: config,
    applies: 'restart',
    validate: assertConfig,
  })
  const active = settings.get()
  assertConfig(active)
  const observations = new ObservationStore(active.codeRead.snapshotMaxBytes, active.maxCursors * 4, active.cursorTtlMs)
  ctx.effect(() => () => observations.clear(), 'dsh-coding-tools.observations')

  if (active.codeRead.enabled) {
    applyCodeReadTool(ctx, active.codeRead, active.inlineMaxBytes, observations)
  }
  if (active.ast.grepEnabled) {
    const disposeAst = applyAstGrepTool(
      ctx,
      active.ast,
      active.inlineMaxBytes,
      active.cursorTtlMs,
      active.maxCursors,
      active.approvals.processStart,
    )
    ctx.effect(() => disposeAst, 'dsh-coding-tools.ast-cursors')
  }

  const lspManager = active.lsp.enabled ? new LspManager(ctx, active.lsp, active.codeRead, active.approvals.processStart) : undefined
  if (lspManager !== undefined) {
    const disposeLspCursors = applyLspTool(
      ctx,
      active.lsp,
      active.codeRead,
      active.inlineMaxBytes,
      active.cursorTtlMs,
      active.maxCursors,
      lspManager,
    )
    ctx.effect(() => disposeLspCursors, 'dsh-coding-tools.lsp-cursors')
    ctx.effect(() => () => lspManager.dispose(), 'dsh-coding-tools.lsp-processes')
  }

  if (active.versionedEdit.enabled) {
    applyEditRangesTool(
      ctx,
      active.versionedEdit,
      active.codeRead,
      active.inlineMaxBytes,
      observations,
      lspManager === undefined ? undefined : input => lspManager.diagnosticsAfterWrite(input),
      active.approvals.editRanges,
    )
  }
}
