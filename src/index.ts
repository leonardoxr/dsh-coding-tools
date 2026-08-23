import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-spill'
import type {} from '@deepseek-ai/dsh-subprocess'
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
export const inject = ['tools', 'fs', 'sandboxPolicy', 'sandbox', 'approval', 'spillStore', 'subprocess'] as const
export { Config }

export function apply(ctx: Context, config: PluginConfig): void {
  assertConfig(config)
  const observations = new ObservationStore(config.codeRead.snapshotMaxBytes, config.maxCursors * 4, config.cursorTtlMs)
  ctx.effect(() => () => observations.clear(), 'dsh-coding-tools.observations')

  if (config.codeRead.enabled) {
    applyCodeReadTool(ctx, config.codeRead, config.inlineMaxBytes, observations)
  }
  if (config.ast.grepEnabled) {
    const disposeAst = applyAstGrepTool(
      ctx,
      config.ast,
      config.inlineMaxBytes,
      config.cursorTtlMs,
      config.maxCursors,
    )
    ctx.effect(() => disposeAst, 'dsh-coding-tools.ast-cursors')
  }

  const lspManager = config.lsp.enabled ? new LspManager(ctx, config.lsp, config.codeRead) : undefined
  if (lspManager !== undefined) {
    const disposeLspCursors = applyLspTool(
      ctx,
      config.lsp,
      config.codeRead,
      config.inlineMaxBytes,
      config.cursorTtlMs,
      config.maxCursors,
      lspManager,
    )
    ctx.effect(() => disposeLspCursors, 'dsh-coding-tools.lsp-cursors')
    ctx.effect(() => () => lspManager.dispose(), 'dsh-coding-tools.lsp-processes')
  }

  if (config.versionedEdit.enabled) {
    if (!config.codeRead.enabled) {
      throw new Error('dsh-coding-tools: versionedEdit.enabled requires codeRead.enabled')
    }
    applyEditRangesTool(
      ctx,
      config.versionedEdit,
      config.codeRead,
      config.inlineMaxBytes,
      observations,
      lspManager === undefined ? undefined : input => lspManager.diagnosticsAfterWrite(input),
    )
  }
}
