export interface CodingToolsSettings {
  approvals: Record<string, unknown> & { editRanges: boolean; processStart: boolean }
  processPolicy: Record<string, unknown> & { allowWindowsPartialReadOnlyProcessConfinement: boolean }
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
  partialWindowsConfinement: boolean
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
  const { approvals, processPolicy, codeRead, versionedEdit, ast, lsp } = value
  if (!isRecord(approvals) || typeof approvals.editRanges !== 'boolean' || typeof approvals.processStart !== 'boolean') return undefined
  if (!isRecord(processPolicy) || typeof processPolicy.allowWindowsPartialReadOnlyProcessConfinement !== 'boolean') return undefined
  if (!isRecord(codeRead) || typeof codeRead.enabled !== 'boolean') return undefined
  if (!isRecord(versionedEdit) || typeof versionedEdit.enabled !== 'boolean') return undefined
  if (!isRecord(ast) || typeof ast.grepEnabled !== 'boolean') return undefined
  if (!isRecord(lsp) || typeof lsp.enabled !== 'boolean') return undefined
  return {
    approvals: { ...approvals, editRanges: approvals.editRanges, processStart: approvals.processStart },
    processPolicy: { ...processPolicy, allowWindowsPartialReadOnlyProcessConfinement: processPolicy.allowWindowsPartialReadOnlyProcessConfinement },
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
    partialWindowsConfinement: settings.processPolicy.allowWindowsPartialReadOnlyProcessConfinement,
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
    && left.partialWindowsConfinement === right.partialWindowsConfinement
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
  const tighteningEditApproval = !current.editApproval && target.editApproval
  const tighteningProcessApproval = !current.processApproval && target.processApproval
  const weakeningEditApproval = current.editApproval && !target.editApproval
  const weakeningProcessApproval = current.processApproval && !target.processApproval

  // Settings fields commit as separate revisions. Tightening approval must land
  // before enabling protected tools; opt-outs land only after those tools have
  // reached their target state. Mixed approval changes therefore write the
  // nested approvals field twice, preserving the still-tightened value between.
  if (tighteningEditApproval || tighteningProcessApproval) {
    writes.push({
      field: 'approvals',
      value: {
        ...settings.approvals,
        editRanges: tighteningEditApproval ? true : current.editApproval,
        processStart: tighteningProcessApproval ? true : current.processApproval,
      },
    })
  }

  // Remove reduced isolation and disable protected features before any opt-out.
  if (current.partialWindowsConfinement && !target.partialWindowsConfinement) {
    writes.push({
      field: 'processPolicy',
      value: { ...settings.processPolicy, allowWindowsPartialReadOnlyProcessConfinement: false },
    })
  }
  if (current.versionedEdit && !target.versionedEdit) {
    writes.push({ field: 'versionedEdit', value: versionedEdit })
  }
  if (current.codeRead && !target.codeRead) {
    writes.push({ field: 'codeRead', value: codeRead })
  }
  if (current.astGrep && !target.astGrep) {
    writes.push({ field: 'ast', value: { ...settings.ast, grepEnabled: false } })
  }
  if (current.lsp && !target.lsp) {
    writes.push({ field: 'lsp', value: { ...settings.lsp, enabled: false } })
  }

  // Enable dependencies and protected features only after approval tightening.
  if (!current.codeRead && target.codeRead) {
    writes.push({ field: 'codeRead', value: codeRead })
  }
  if (!current.versionedEdit && target.versionedEdit) {
    writes.push({ field: 'versionedEdit', value: versionedEdit })
  }
  if (!current.astGrep && target.astGrep) {
    writes.push({ field: 'ast', value: { ...settings.ast, grepEnabled: true } })
  }
  if (!current.lsp && target.lsp) {
    writes.push({ field: 'lsp', value: { ...settings.lsp, enabled: true } })
  }

  // Reduced isolation and approval opt-outs are the final weakening changes.
  if (!current.partialWindowsConfinement && target.partialWindowsConfinement) {
    writes.push({
      field: 'processPolicy',
      value: { ...settings.processPolicy, allowWindowsPartialReadOnlyProcessConfinement: true },
    })
  }
  if (weakeningEditApproval || weakeningProcessApproval) {
    writes.push({
      field: 'approvals',
      value: { ...settings.approvals, editRanges: target.editApproval, processStart: target.processApproval },
    })
  }
  return writes
}

function availabilityAfterWrite(
  current: ToolAvailability,
  write: SettingsWrite,
): ToolAvailability {
  if (write.field === 'codeRead') return { ...current, codeRead: (write.value as CodingToolsSettings['codeRead']).enabled }
  if (write.field === 'versionedEdit') return { ...current, versionedEdit: (write.value as CodingToolsSettings['versionedEdit']).enabled }
  if (write.field === 'ast') return { ...current, astGrep: (write.value as CodingToolsSettings['ast']).grepEnabled }
  if (write.field === 'lsp') return { ...current, lsp: (write.value as CodingToolsSettings['lsp']).enabled }
  if (write.field === 'processPolicy') {
    return { ...current, partialWindowsConfinement: (write.value as CodingToolsSettings['processPolicy']).allowWindowsPartialReadOnlyProcessConfinement }
  }
  const approvals = write.value as CodingToolsSettings['approvals']
  return { ...current, editApproval: approvals.editRanges, processApproval: approvals.processStart }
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
  for (let attempt = 0; attempt <= 7; attempt += 1) {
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
    expected = availabilityAfterWrite(expected, write)
  }
  throw new Error('coding-tools availability save exceeded its bounded write plan')
}
