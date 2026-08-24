import { describe, expect, it } from 'vitest'
import { Config, assertConfig } from '../src/config.js'
import { SETTINGS_NAMESPACE } from '../src/index.js'
import { WINDOWS_PARTIAL_CONFINEMENT_WARNING, showWindowsPartialConfinementWarning } from '../src/client/index.js'

describe('coding tools Settings UI', () => {
  it('defaults approval prompts on and Windows partial confinement off', () => {
    expect(Config({}).approvals).toEqual({ editRanges: true, processStart: true })
    expect(Config({}).processPolicy).toEqual({ allowWindowsPartialReadOnlyProcessConfinement: false })
    expect(Config({ approvals: { editRanges: false, processStart: false } }).approvals)
      .toEqual({ editRanges: false, processStart: false })
    expect(Config({ processPolicy: { allowWindowsPartialReadOnlyProcessConfinement: true } }).processPolicy)
      .toEqual({ allowWindowsPartialReadOnlyProcessConfinement: true })
    expect(() => Config({ processPolicy: { allowWindowsPartialReadOnlyProcessConfinement: 'yes' as never } }))
      .toThrow()
  })

  it('keeps the warning visible when persisted policy enables behind a stale unrelated draft', () => {
    expect(showWindowsPartialConfinementWarning(false, false)).toBe(false)
    expect(showWindowsPartialConfinementWarning(false, true)).toBe(true)
    expect(showWindowsPartialConfinementWarning(true, false)).toBe(true)
    expect(showWindowsPartialConfinementWarning(true, true)).toBe(true)
  })

  it('states the material native Windows isolation limitations', () => {
    expect(WINDOWS_PARTIAL_CONFINEMENT_WARNING).toMatch(/trusted repositories/iu)
    expect(WINDOWS_PARTIAL_CONFINEMENT_WARNING).toMatch(/Everyone-writable ACLs/iu)
    expect(WINDOWS_PARTIAL_CONFINEMENT_WARNING).toMatch(/NTFS hard links/iu)
    expect(WINDOWS_PARTIAL_CONFINEMENT_WARNING).toMatch(/FAT-class targets outside granted roots remain writable/iu)
    expect(WINDOWS_PARTIAL_CONFINEMENT_WARNING).toMatch(/does not isolate reads, network access, or process visibility/iu)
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
