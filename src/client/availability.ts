export interface CodingToolsSettings {
  codeRead: Record<string, unknown> & { enabled: boolean }
  versionedEdit: Record<string, unknown> & { enabled: boolean }
  ast: Record<string, unknown> & { grepEnabled: boolean }
  lsp: Record<string, unknown> & { enabled: boolean }
}

export interface ToolAvailability {
  codeRead: boolean
  versionedEdit: boolean
  astGrep: boolean
  lsp: boolean
}

export type AvailabilityKey = keyof ToolAvailability
export type SettingsField = keyof CodingToolsSettings

export interface SettingsWrite {
  field: SettingsField
  value: CodingToolsSettings[SettingsField]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function decodeCodingToolsSettings(value: unknown): CodingToolsSettings | undefined {
  if (!isRecord(value)) return undefined
  const { codeRead, versionedEdit, ast, lsp } = value
  if (!isRecord(codeRead) || typeof codeRead.enabled !== 'boolean') return undefined
  if (!isRecord(versionedEdit) || typeof versionedEdit.enabled !== 'boolean') return undefined
  if (!isRecord(ast) || typeof ast.grepEnabled !== 'boolean') return undefined
  if (!isRecord(lsp) || typeof lsp.enabled !== 'boolean') return undefined
  return {
    codeRead: { ...codeRead, enabled: codeRead.enabled },
    versionedEdit: { ...versionedEdit, enabled: versionedEdit.enabled },
    ast: { ...ast, grepEnabled: ast.grepEnabled },
    lsp: { ...lsp, enabled: lsp.enabled },
  }
}

export function readAvailability(settings: CodingToolsSettings): ToolAvailability {
  return {
    codeRead: settings.codeRead.enabled,
    versionedEdit: settings.versionedEdit.enabled,
    astGrep: settings.ast.grepEnabled,
    lsp: settings.lsp.enabled,
  }
}

export function stageAvailability(
  current: ToolAvailability,
  key: AvailabilityKey,
  enabled: boolean,
): ToolAvailability {
  const next = { ...current, [key]: enabled }
  if (key === 'codeRead' && !enabled) next.versionedEdit = false
  if (key === 'versionedEdit' && enabled) next.codeRead = true
  return next
}

export function availabilityEquals(left: ToolAvailability, right: ToolAvailability): boolean {
  return left.codeRead === right.codeRead
    && left.versionedEdit === right.versionedEdit
    && left.astGrep === right.astGrep
    && left.lsp === right.lsp
}

export function buildAvailabilityWritePlan(
  settings: CodingToolsSettings,
  target: ToolAvailability,
): SettingsWrite[] {
  if (target.versionedEdit && !target.codeRead) {
    throw new Error('edit_ranges requires code_read')
  }

  const current = readAvailability(settings)
  const writes: SettingsWrite[] = []
  const codeRead = { ...settings.codeRead, enabled: target.codeRead }
  const versionedEdit = { ...settings.versionedEdit, enabled: target.versionedEdit }

  // Keep every intermediate Host state valid while each revision-fenced field
  // write lands independently.
  if (current.versionedEdit && !target.versionedEdit) {
    writes.push({ field: 'versionedEdit', value: versionedEdit })
  }
  if (current.codeRead !== target.codeRead) {
    writes.push({ field: 'codeRead', value: codeRead })
  }
  if (!current.versionedEdit && target.versionedEdit) {
    writes.push({ field: 'versionedEdit', value: versionedEdit })
  }
  if (current.astGrep !== target.astGrep) {
    writes.push({ field: 'ast', value: { ...settings.ast, grepEnabled: target.astGrep } })
  }
  if (current.lsp !== target.lsp) {
    writes.push({ field: 'lsp', value: { ...settings.lsp, enabled: target.lsp } })
  }
  return writes
}
