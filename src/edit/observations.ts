import type { FsTarget, FsVersion } from '@deepseek-ai/dsh-fs'
import { fail } from '../errors.js'

export interface LineInterval {
  start: number
  end: number
}

export interface Observation {
  owner: string
  targetKey: string
  version: string
  providerVersion: FsVersion
  intervals: LineInterval[]
  snapshot?: Uint8Array
  touchedAt: number
}

function observationKey(owner: string, targetKey: string, version: string): string {
  return `${owner}\0${targetKey}\0${version}`
}

function mergeIntervals(intervals: LineInterval[]): LineInterval[] {
  const sorted = intervals.slice().sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: LineInterval[] = []
  for (const current of sorted) {
    const previous = merged.at(-1)
    if (previous === undefined || current.start > previous.end + 1) {
      merged.push({ ...current })
    } else {
      previous.end = Math.max(previous.end, current.end)
    }
  }
  return merged
}

function covers(intervals: readonly LineInterval[], range: LineInterval): boolean {
  return intervals.some(interval => interval.start <= range.start && interval.end >= range.end)
}

export class ObservationStore {
  private readonly entries = new Map<string, Observation>()
  private snapshotBytes = 0

  constructor(
    private readonly maxSnapshotBytes: number,
    private readonly maxEntries = 1_024,
    private readonly ttlMs = 10 * 60_000,
  ) {}

  record(input: {
    owner: string
    target: FsTarget
    version: string
    providerVersion: FsVersion
    interval?: LineInterval
    snapshot?: Uint8Array
  }): Observation {
    this.pruneExpired()
    const targetKey = String(input.target.targetKey)
    const key = observationKey(input.owner, targetKey, input.version)
    const existing = this.entries.get(key)
    const intervals = mergeIntervals([...(existing?.intervals ?? []), ...(input.interval === undefined ? [] : [input.interval])])
    let snapshot = existing?.snapshot
    if (snapshot === undefined && input.snapshot !== undefined && input.snapshot.byteLength <= this.maxSnapshotBytes) {
      snapshot = input.snapshot.slice()
      this.snapshotBytes += snapshot.byteLength
    }
    if (existing?.snapshot !== undefined && snapshot !== existing.snapshot) this.snapshotBytes -= existing.snapshot.byteLength
    const observation: Observation = {
      owner: input.owner,
      targetKey,
      version: input.version,
      providerVersion: input.providerVersion,
      intervals,
      ...(snapshot === undefined ? {} : { snapshot }),
      touchedAt: Date.now(),
    }
    this.entries.delete(key)
    this.entries.set(key, observation)
    this.evictEntries()
    this.evictSnapshots()
    return observation
  }

  require(
    owner: string,
    target: FsTarget,
    version: string,
    ranges: readonly LineInterval[],
    requireRanges: boolean,
  ): Observation {
    this.pruneExpired()
    const key = observationKey(owner, String(target.targetKey), version)
    const observation = this.entries.get(key)
    if (observation === undefined) {
      fail('file/version was not observed by code_read in this session; reread it', 'CODING_NOT_OBSERVED')
    }
    if (requireRanges) {
      const missing = ranges.find(range => !covers(observation.intervals, range))
      if (missing !== undefined) {
        fail(`source lines ${missing.start}-${missing.end} were not observed at this version; reread that range`, 'CODING_NOT_OBSERVED')
      }
    }
    observation.touchedAt = Date.now()
    this.entries.delete(key)
    this.entries.set(key, observation)
    return observation
  }

  invalidateTarget(owner: string, target: FsTarget): void {
    const targetKey = String(target.targetKey)
    for (const [key, entry] of this.entries) {
      if (entry.owner !== owner || entry.targetKey !== targetKey) continue
      this.delete(key)
    }
  }

  clear(): void {
    this.entries.clear()
    this.snapshotBytes = 0
  }

  private delete(key: string): void {
    const entry = this.entries.get(key)
    if (entry === undefined) return
    if (entry.snapshot !== undefined) this.snapshotBytes -= entry.snapshot.byteLength
    this.entries.delete(key)
  }

  private pruneExpired(): void {
    const cutoff = Date.now() - this.ttlMs
    for (const [key, entry] of this.entries) if (entry.touchedAt < cutoff) this.delete(key)
  }

  private evictEntries(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.delete(oldest)
    }
  }

  private evictSnapshots(): void {
    if (this.snapshotBytes <= this.maxSnapshotBytes) return
    for (const entry of this.entries.values()) {
      if (entry.snapshot === undefined) continue
      this.snapshotBytes -= entry.snapshot.byteLength
      delete entry.snapshot
      if (this.snapshotBytes <= this.maxSnapshotBytes) break
    }
  }
}
