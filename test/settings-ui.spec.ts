import { describe, expect, it } from 'vitest'
import { Config, assertConfig } from '../src/config.js'
import { SETTINGS_NAMESPACE } from '../src/index.js'

describe('coding tools Settings UI', () => {
  it('defaults approval prompts on and accepts explicit operator opt-out', () => {
    expect(Config({}).approvals).toEqual({ editRanges: true, processStart: true })
    expect(Config({ approvals: { editRanges: false, processStart: false } }).approvals)
      .toEqual({ editRanges: false, processStart: false })
  })

  it('uses a stable plugin namespace and rejects unsafe tool dependencies', () => {
    expect(String(SETTINGS_NAMESPACE)).toBe('coding-tools')
    const value = Config({
      codeRead: { enabled: false },
      versionedEdit: { enabled: true },
    })
    expect(() => assertConfig(value)).toThrow(/requires codeRead.enabled/u)
  })
})
