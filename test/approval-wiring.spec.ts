import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'

const captures = vi.hoisted(() => ({
  astApproval: undefined as boolean | undefined,
  astPartial: undefined as boolean | undefined,
  editApproval: undefined as boolean | undefined,
  lspApproval: undefined as boolean | undefined,
  lspPartial: undefined as boolean | undefined,
}))

vi.mock('../src/ast/ast-grep-tool.js', () => ({
  applyAstGrepTool: (...args: unknown[]) => {
    captures.astApproval = args[5] as boolean
    captures.astPartial = args[6] as boolean
    return async () => undefined
  },
}))

vi.mock('../src/edit/code-read-tool.js', () => ({
  applyCodeReadTool: () => async () => undefined,
}))

vi.mock('../src/edit/edit-ranges-tool.js', () => ({
  applyEditRangesTool: (...args: unknown[]) => {
    captures.editApproval = args[6] as boolean
    return async () => undefined
  },
}))

vi.mock('../src/lsp/lsp-manager.js', () => ({
  LspManager: class {
    constructor(...args: unknown[]) {
      captures.lspApproval = args[2] as boolean
      captures.lspPartial = args[3] as boolean
    }

    diagnosticsAfterWrite(): Promise<undefined> { return Promise.resolve(undefined) }
    dispose(): Promise<void> { return Promise.resolve() }
  },
}))

vi.mock('../src/lsp/lsp-tool.js', () => ({
  applyLspTool: () => async () => undefined,
}))

import { Config, apply } from '../src/index.js'

describe('approval Settings lifecycle wiring', () => {
  it('passes the resolved opt-out to edits, AST, and LSP startup', async () => {
    const base = Config({})
    const selected = Config({
      approvals: { editRanges: false, processStart: false },
      processPolicy: { allowWindowsPartialReadOnlyProcessConfinement: true },
    })
    const ctx = {
      fs: { sandboxMode: 'workspace-write' },
      settings: { register: () => ({ get: () => selected, watch: () => () => {} }) },
      tools: { guard: () => () => {} },
      effect(callback: () => unknown) { return callback() },
    } as unknown as Context

    await apply(ctx, base)

    expect(captures).toEqual({
      astApproval: false,
      astPartial: true,
      editApproval: false,
      lspApproval: false,
      lspPartial: true,
    })
  })
})
