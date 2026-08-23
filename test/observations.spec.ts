import { describe, expect, it } from 'vitest'
import { FsTargetKey, FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'
import { ObservationStore } from '../src/edit/observations.js'

const target: FsTarget = { targetKey: FsTargetKey('file-a'), displayPath: 'file-a.ts' }

describe('owner-scoped observations', () => {
  it('requires the exact owner, target, version, and observed range', () => {
    const store = new ObservationStore(1_024)
    store.record({
      owner: 'session-a', target, version: 'digest-a', providerVersion: FsVersion('provider-a'),
      interval: { start: 2, end: 4 }, snapshot: Buffer.from('content'),
    })
    expect(store.require('session-a', target, 'digest-a', [{ start: 3, end: 4 }], true).snapshot).toBeDefined()
    expect(() => store.require('session-b', target, 'digest-a', [], false)).toThrow(/not observed/u)
    expect(() => store.require('session-a', target, 'digest-b', [], false)).toThrow(/not observed/u)
    expect(() => store.require('session-a', target, 'digest-a', [{ start: 1, end: 2 }], true)).toThrow(/not observed/u)
  })

  it('merges adjacent observed windows and invalidates after writes', () => {
    const store = new ObservationStore(1_024)
    for (const interval of [{ start: 1, end: 2 }, { start: 3, end: 5 }]) {
      store.record({ owner: 'owner', target, version: 'v', providerVersion: FsVersion('provider'), interval })
    }
    expect(store.require('owner', target, 'v', [{ start: 1, end: 5 }], true).intervals).toEqual([{ start: 1, end: 5 }])
    store.invalidateTarget('owner', target)
    expect(() => store.require('owner', target, 'v', [], false)).toThrow(/not observed/u)
  })
})
