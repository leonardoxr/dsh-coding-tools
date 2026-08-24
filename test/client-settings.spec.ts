import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { apply } from '../src/client/index.js'
import {
  buildAvailabilityWritePlan,
  decodeCodingToolsSettings,
  readAvailability,
  saveAvailability,
  stageAvailability,
  type AvailabilitySettingsScope,
  type CodingToolsSettings,
} from '../src/client/availability.js'

function settings(overrides: Partial<{
  codeRead: boolean
  versionedEdit: boolean
  astGrep: boolean
  lsp: boolean
  editApproval: boolean
  processApproval: boolean
  partialWindowsConfinement: boolean
}> = {}): CodingToolsSettings {
  return {
    approvals: {
      editRanges: overrides.editApproval ?? true,
      processStart: overrides.processApproval ?? true,
      auditLabel: 'preserve-me',
    },
    processPolicy: {
      allowWindowsPartialReadOnlyProcessConfinement: overrides.partialWindowsConfinement ?? false,
      policyLabel: 'preserve-policy',
    },
    codeRead: { enabled: overrides.codeRead ?? true, maxLines: 2_000 },
    versionedEdit: { enabled: overrides.versionedEdit ?? true, maxEdits: 128 },
    ast: { grepEnabled: overrides.astGrep ?? true, maxMatches: 500 },
    lsp: { enabled: overrides.lsp ?? true, servers: {} },
  }
}

describe('client coding-tools settings card', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('registers a visible card under the served settings namespace', () => {
    let namespace: string | undefined
    let slot: string | undefined
    let key: string | undefined
    vi.stubGlobal('document', {
      querySelector: () => null,
      createElement: () => ({ dataset: {}, remove: vi.fn(), textContent: '' }),
      head: { appendChild: vi.fn() },
    })

    const context = {
      settingsScope: {
        bind: (spec: { namespace: string }) => {
          namespace = spec.namespace
          return {}
        },
      },
      effect: (mount: () => unknown) => { mount() },
      slots: {
        inject: (name: string, mount: () => unknown) => {
          slot = name
          mount()
        },
        register: (spec: { key?: string }) => {
          key = spec.key
          return () => {}
        },
      },
    } as unknown as ClientContext

    apply(context)
    expect({ namespace, slot, key }).toEqual({
      namespace: 'coding-tools',
      slot: 'settings.plugin.item',
      key: 'coding-tools',
    })
  })

  it('rejects malformed namespace values', () => {
    expect(decodeCodingToolsSettings(null)).toBeUndefined()
    expect(decodeCodingToolsSettings({
      approvals: { editRanges: true, processStart: true },
      processPolicy: { allowWindowsPartialReadOnlyProcessConfinement: false },
      codeRead: { enabled: true },
      versionedEdit: { enabled: true },
      ast: { grepEnabled: true },
      lsp: { enabled: 'yes' },
    })).toBeUndefined()
    expect(decodeCodingToolsSettings({
      ...settings(),
      processPolicy: { allowWindowsPartialReadOnlyProcessConfinement: 'yes' },
    })).toBeUndefined()
  })

  it('keeps edit_ranges and code_read dependency safe while staging', () => {
    const initial = readAvailability(settings())
    expect(stageAvailability(initial, 'codeRead', false)).toEqual({
      codeRead: false,
      versionedEdit: false,
      astGrep: true,
      lsp: true,
      editApproval: true,
      processApproval: true,
      partialWindowsConfinement: false,
    })

    const disabled = readAvailability(settings({ codeRead: false, versionedEdit: false }))
    expect(stageAvailability(disabled, 'versionedEdit', true)).toEqual({
      codeRead: true,
      versionedEdit: true,
      astGrep: true,
      lsp: true,
      editApproval: true,
      processApproval: true,
      partialWindowsConfinement: false,
    })
  })

  it('orders disabling writes so every intermediate Host state is valid', () => {
    const current = settings()
    const target = stageAvailability(readAvailability(current), 'codeRead', false)
    const plan = buildAvailabilityWritePlan(current, target)
    expect(plan.map((write) => write.field)).toEqual(['versionedEdit', 'codeRead'])
    expect(plan[0]?.value).toMatchObject({ enabled: false, maxEdits: 128 })
    expect(plan[1]?.value).toMatchObject({ enabled: false, maxLines: 2_000 })
  })

  it('orders enabling writes so code_read lands before edit_ranges', () => {
    const current = settings({ codeRead: false, versionedEdit: false })
    const target = stageAvailability(readAvailability(current), 'versionedEdit', true)
    expect(buildAvailabilityWritePlan(current, target).map((write) => write.field))
      .toEqual(['codeRead', 'versionedEdit'])
  })

  it('refuses an unsafe target and preserves non-availability fields', () => {
    const current = settings({ codeRead: false, versionedEdit: false })
    expect(() => buildAvailabilityWritePlan(current, {
      codeRead: false,
      versionedEdit: true,
      astGrep: true,
      lsp: true,
      editApproval: true,
      processApproval: true,
      partialWindowsConfinement: false,
    })).toThrow('edit_ranges requires code_read')

    const plan = buildAvailabilityWritePlan(settings(), {
      codeRead: true,
      versionedEdit: true,
      astGrep: false,
      lsp: false,
      editApproval: true,
      processApproval: true,
      partialWindowsConfinement: false,
    })
    expect(plan).toEqual([
      { field: 'ast', value: { grepEnabled: false, maxMatches: 500 } },
      { field: 'lsp', value: { enabled: false, servers: {} } },
    ])
  })

  it('rebuilds later nested writes from the latest Settings snapshot', async () => {
    let value = settings()
    let revision = 7
    const fields: string[] = []
    const scope: AvailabilitySettingsScope = {
      getSnapshot: () => ({ status: 'ready', value, revision }),
      set: async (field, next) => {
        fields.push(field)
        value = { ...value, [field]: next as CodingToolsSettings[keyof CodingToolsSettings] }
        revision += 1
        if (field === 'versionedEdit') {
          value = { ...value, codeRead: { ...value.codeRead, maxLines: 9_999 } }
          revision += 1
        }
      },
    }

    const target = stageAvailability(readAvailability(value), 'codeRead', false)
    await saveAvailability(scope, target, 7)
    expect(fields).toEqual(['versionedEdit', 'codeRead'])
    expect(value.codeRead).toMatchObject({ enabled: false, maxLines: 9_999 })
  })

  it('writes approval preferences together and preserves advanced fields', () => {
    const current = settings()
    let target = stageAvailability(readAvailability(current), 'editApproval', false)
    target = stageAvailability(target, 'processApproval', false)

    expect(buildAvailabilityWritePlan(current, target)).toEqual([{
      field: 'approvals',
      value: { editRanges: false, processStart: false, auditLabel: 'preserve-me' },
    }])
  })

  it('writes the Windows compatibility opt-in separately and preserves advanced policy fields', () => {
    const current = settings()
    const target = stageAvailability(readAvailability(current), 'partialWindowsConfinement', true)
    expect(buildAvailabilityWritePlan(current, target)).toEqual([{
      field: 'processPolicy',
      value: { allowWindowsPartialReadOnlyProcessConfinement: true, policyLabel: 'preserve-policy' },
    }])
  })

  it('completes the maximum six-field live write plan within its fixed bound', async () => {
    let value = settings()
    let revision = 20
    const fields: string[] = []
    const scope: AvailabilitySettingsScope = {
      getSnapshot: () => ({ status: 'ready', value, revision }),
      set: async (field, next) => {
        fields.push(field)
        value = { ...value, [field]: next as CodingToolsSettings[keyof CodingToolsSettings] }
        revision += 1
      },
    }
    let target = stageAvailability(readAvailability(value), 'codeRead', false)
    target = stageAvailability(target, 'astGrep', false)
    target = stageAvailability(target, 'lsp', false)
    target = stageAvailability(target, 'partialWindowsConfinement', true)
    target = stageAvailability(target, 'editApproval', false)
    target = stageAvailability(target, 'processApproval', false)
    await saveAvailability(scope, target, 20)
    expect(fields).toEqual(['versionedEdit', 'codeRead', 'ast', 'lsp', 'processPolicy', 'approvals'])
    expect(readAvailability(value)).toEqual(target)
  })

  it('completes the seven-write mixed tightening and opt-out plan within its bound', async () => {
    let value = settings({ editApproval: false, processApproval: true })
    let revision = 25
    const fields: string[] = []
    const scope: AvailabilitySettingsScope = {
      getSnapshot: () => ({ status: 'ready', value, revision }),
      set: async (field, next) => {
        fields.push(field)
        value = { ...value, [field]: next as CodingToolsSettings[keyof CodingToolsSettings] }
        revision += 1
      },
    }
    let target = stageAvailability(readAvailability(value), 'codeRead', false)
    target = stageAvailability(target, 'astGrep', false)
    target = stageAvailability(target, 'lsp', false)
    target = stageAvailability(target, 'partialWindowsConfinement', true)
    target = stageAvailability(target, 'editApproval', true)
    target = stageAvailability(target, 'processApproval', false)
    await saveAvailability(scope, target, 25)
    expect(fields).toEqual(['approvals', 'versionedEdit', 'codeRead', 'ast', 'lsp', 'processPolicy', 'approvals'])
    expect(readAvailability(value)).toEqual(target)
  })

  it('commits approval tightening before protected tools and reduced isolation', () => {
    const current = settings({
      codeRead: false, versionedEdit: false, astGrep: false, lsp: false,
      editApproval: false, processApproval: false, partialWindowsConfinement: false,
    })
    let target = readAvailability(current)
    target = stageAvailability(target, 'versionedEdit', true)
    target = stageAvailability(target, 'astGrep', true)
    target = stageAvailability(target, 'lsp', true)
    target = stageAvailability(target, 'partialWindowsConfinement', true)
    target = stageAvailability(target, 'editApproval', true)
    target = stageAvailability(target, 'processApproval', true)
    const plan = buildAvailabilityWritePlan(current, target)
    expect(plan.map(write => write.field)).toEqual(['approvals', 'codeRead', 'versionedEdit', 'ast', 'lsp', 'processPolicy'])
    expect(plan[0]?.value).toMatchObject({ editRanges: true, processStart: true })
  })

  it('splits mixed approval tightening and opt-out around protected tool changes', () => {
    const current = settings({ versionedEdit: false, astGrep: true, editApproval: false, processApproval: true })
    let target = readAvailability(current)
    target = stageAvailability(target, 'versionedEdit', true)
    target = stageAvailability(target, 'astGrep', false)
    target = stageAvailability(target, 'editApproval', true)
    target = stageAvailability(target, 'processApproval', false)
    const plan = buildAvailabilityWritePlan(current, target)
    expect(plan.map(write => write.field)).toEqual(['approvals', 'ast', 'versionedEdit', 'approvals'])
    expect(plan[0]?.value).toMatchObject({ editRanges: true, processStart: true })
    expect(plan.at(-1)?.value).toMatchObject({ editRanges: true, processStart: false })
  })

  it('leaves a security-tightened prefix when a later reduced-isolation write fails', async () => {
    let value = settings({ astGrep: false, processApproval: false, partialWindowsConfinement: false })
    let revision = 30
    const scope: AvailabilitySettingsScope = {
      getSnapshot: () => ({ status: 'ready', value, revision }),
      set: async (field, next) => {
        if (field === 'processPolicy') throw new Error('synthetic policy write failure')
        value = { ...value, [field]: next as CodingToolsSettings[keyof CodingToolsSettings] }
        revision += 1
      },
    }
    let target = stageAvailability(readAvailability(value), 'astGrep', true)
    target = stageAvailability(target, 'processApproval', true)
    target = stageAvailability(target, 'partialWindowsConfinement', true)
    await expect(saveAvailability(scope, target, 30)).rejects.toThrow(/synthetic policy write failure/u)
    expect(readAvailability(value)).toMatchObject({
      astGrep: true,
      processApproval: true,
      partialWindowsConfinement: false,
    })
  })

  it('rejects a stale draft before writing', async () => {
    let writes = 0
    const value = settings()
    const scope: AvailabilitySettingsScope = {
      getSnapshot: () => ({ status: 'ready', value, revision: 4 }),
      set: async () => { writes += 1 },
    }
    const target = stageAvailability(readAvailability(value), 'lsp', false)
    await expect(saveAvailability(scope, target, 3)).rejects.toThrow('changed while editing')
    expect(writes).toBe(0)
  })

  it('aborts when availability drifts between dependency-ordered writes', async () => {
    let value = settings()
    let revision = 11
    const scope: AvailabilitySettingsScope = {
      getSnapshot: () => ({ status: 'ready', value, revision }),
      set: async (field, next) => {
        value = { ...value, [field]: next as CodingToolsSettings[keyof CodingToolsSettings] }
        revision += 1
        if (field === 'versionedEdit') {
          value = { ...value, ast: { ...value.ast, grepEnabled: false } }
          revision += 1
        }
      },
    }

    const target = stageAvailability(readAvailability(value), 'codeRead', false)
    await expect(saveAvailability(scope, target, 11)).rejects.toThrow('changed while saving')
    expect(value.codeRead.enabled).toBe(true)
    expect(value.versionedEdit.enabled).toBe(false)
  })
})
