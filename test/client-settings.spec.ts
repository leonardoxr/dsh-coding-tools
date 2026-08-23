import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { apply } from '../src/client/index.js'
import {
  buildAvailabilityWritePlan,
  decodeCodingToolsSettings,
  readAvailability,
  stageAvailability,
  type CodingToolsSettings,
} from '../src/client/availability.js'

function settings(overrides: Partial<{
  codeRead: boolean
  versionedEdit: boolean
  astGrep: boolean
  lsp: boolean
}> = {}): CodingToolsSettings {
  return {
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
      codeRead: { enabled: true },
      versionedEdit: { enabled: true },
      ast: { grepEnabled: true },
      lsp: { enabled: 'yes' },
    })).toBeUndefined()
  })

  it('keeps edit_ranges and code_read dependency safe while staging', () => {
    const initial = readAvailability(settings())
    expect(stageAvailability(initial, 'codeRead', false)).toEqual({
      codeRead: false,
      versionedEdit: false,
      astGrep: true,
      lsp: true,
    })

    const disabled = readAvailability(settings({ codeRead: false, versionedEdit: false }))
    expect(stageAvailability(disabled, 'versionedEdit', true)).toEqual({
      codeRead: true,
      versionedEdit: true,
      astGrep: true,
      lsp: true,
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
    })).toThrow('edit_ranges requires code_read')

    const plan = buildAvailabilityWritePlan(settings(), {
      codeRead: true,
      versionedEdit: true,
      astGrep: false,
      lsp: false,
    })
    expect(plan).toEqual([
      { field: 'ast', value: { grepEnabled: false, maxMatches: 500 } },
      { field: 'lsp', value: { enabled: false, servers: {} } },
    ])
  })
})
