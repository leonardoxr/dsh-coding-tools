export interface CodingToolsSettings {
  approvals: Record<string, unknown> & { editRanges: boolean; processStart: boolean }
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
  editApproval: boolean
  processApproval: boolean
}

export type AvailabilityKey = keyof ToolAvailability
export type SettingsField = keyof CodingToolsSettings

export interface SettingsWrite {
  field: SettingsField
  value: CodingToolsSettings[SettingsField]
}

export interface AvailabilitySettingsSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: CodingToolsSettings | undefined
  revision: number | undefined
}

export interface AvailabilitySettingsScope {
  getSnapshot(): AvailabilitySettingsSnapshot
  set(field: string, value: unknown): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function decodeCodingToolsSettings(value: unknown): CodingToolsSettings | undefined {
  if (!isRecord(value)) return undefined
  const { approvals, codeRead, versionedEdit, ast, lsp } = value
  if (!isRecord(approvals) || typeof approvals.editRanges !== 'boolean' || typeof approvals.processStart !== 'boolean') return undefined
  if (!isRecord(codeRead) || typeof codeRead.enabled !== 'boolean') return undefined
  if (!isRecord(versionedEdit) || typeof versionedEdit.enabled !== 'boolean') return undefined
  if (!isRecord(ast) || typeof ast.grepEnabled !== 'boolean') return undefined
  if (!isRecord(lsp) || typeof lsp.enabled !== 'boolean') return undefined
  return {
    approvals: { ...approvals, editRanges: approvals.editRanges, processStart: approvals.processStart },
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
    editApproval: settings.approvals.editRanges,
    processApproval: settings.approvals.processStart,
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
    && left.editApproval === right.editApproval
    && left.processApproval === right.processApproval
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
  if (current.editApproval !== target.editApproval || current.processApproval !== target.processApproval) {
    writes.push({
      field: 'approvals',
      value: { ...settings.approvals, editRanges: target.editApproval, processStart: target.processApproval },
    })
  }
  return writes
}

function availabilityAfterWrite(
  current: ToolAvailability,
  field: SettingsField,
  target: ToolAvailability,
): ToolAvailability {
  if (field === 'codeRead') return { ...current, codeRead: target.codeRead }
  if (field === 'versionedEdit') return { ...current, versionedEdit: target.versionedEdit }
  if (field === 'ast') return { ...current, astGrep: target.astGrep }
  if (field === 'lsp') return { ...current, lsp: target.lsp }
  return { ...current, editApproval: target.editApproval, processApproval: target.processApproval }
}

export async function saveAvailability(
  scope: AvailabilitySettingsScope,
  target: ToolAvailability,
  expectedRevision: number,
): Promise<void> {
  const initial = scope.getSnapshot()
  if (initial.status !== 'ready' || initial.value === undefined || initial.revision === undefined) {
    throw new Error('coding-tools settings are not ready')
  }
  if (initial.revision !== expectedRevision) {
    throw new Error('coding-tools settings changed while editing; discard and try again')
  }

  let expected = readAvailability(initial.value)
  for (let attempt = 0; attempt <= 5; attempt += 1) {
    const snapshot = attempt === 0 ? initial : scope.getSnapshot()
    if (snapshot.status !== 'ready' || snapshot.value === undefined) {
      throw new Error('coding-tools settings became unavailable while saving')
    }
    const actual = readAvailability(snapshot.value)
    if (!availabilityEquals(actual, expected)) {
      throw new Error('coding-tools availability changed while saving; discard and try again')
    }

    // Rebuild from the latest nested objects before each queued write. This
    // preserves unrelated concurrent changes while SettingsScope supplies its
    // latest revision fence to the immediately following set call.
    const write = buildAvailabilityWritePlan(snapshot.value, target)[0]
    if (write === undefined) return
    await scope.set(write.field, write.value)
    expected = availabilityAfterWrite(expected, write.field, target)
  }
  throw new Error('coding-tools availability save exceeded its bounded write plan')
}
