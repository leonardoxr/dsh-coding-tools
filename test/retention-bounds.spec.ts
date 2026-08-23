import { describe, expect, it, vi } from 'vitest'
import { CursorStore } from '../src/pagination/cursor-store.js'
import { ObservationStore } from '../src/edit/observations.js'
import { FsTargetKey, FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'

describe('retention bounds', () => {
  it('rejects cursor item and byte quota overflow', () => {
    const itemBound = new CursorStore<number, object>(10_000, 4, 1_024, 2)
    expect(() => itemBound.firstPage('o', 'q', [1, 2, 3], {}, 1)).toThrow(/item quota/u)
    const byteBound = new CursorStore<string, object>(10_000, 4, 32, 10)
    expect(() => byteBound.firstPage('o', 'q', ['x'.repeat(100)], {}, 1)).toThrow(/byte quota/u)
  })

  it('expires observation metadata, not only snapshots', () => {
    vi.useFakeTimers()
    try {
      const target: FsTarget = { targetKey: FsTargetKey('file'), displayPath: 'file.ts' }
      const store = new ObservationStore(1_024, 4, 50)
      store.record({ owner: 'o', target, version: 'v', providerVersion: FsVersion('p'), interval: { start: 1, end: 1 } })
      vi.advanceTimersByTime(51)
      expect(() => store.require('o', target, 'v', [], false)).toThrow(/not observed/u)
    } finally {
      vi.useRealTimers()
    }
  })
})
