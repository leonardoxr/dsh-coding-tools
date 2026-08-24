import { randomBytes } from 'node:crypto'
import { fail } from '../errors.js'

interface CursorEntry<T, M> {
  owner: string
  query: string
  items: T[]
  offset: number
  metadata: M
  bytes: number
  expiresAt: number
}

export interface CursorPage<T, M> {
  items: T[]
  metadata: M
  nextCursor?: string
}

export interface CursorPageBudget<T, M> {
  maxBytes: number
  measure(page: CursorPage<T, M>): number
}

export class CursorStore<T, M> {
  private readonly entries = new Map<string, CursorEntry<T, M>>()
  private retainedBytes = 0

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly maxBytes = 64 * 1024 * 1024,
    private readonly maxItems = 50_000,
  ) {}

  firstPage(owner: string, query: string, items: T[], metadata: M, limit: number, budget?: CursorPageBudget<T, M>): CursorPage<T, M> {
    this.prune()
    if (items.length > this.maxItems) fail('cursor item quota exceeded', 'CODING_LIMIT_EXCEEDED')
    let bytes: number
    try {
      bytes = Buffer.byteLength(JSON.stringify({ items, metadata }), 'utf8')
    } catch {
      fail('cursor result is not serializable', 'CODING_INTERNAL')
    }
    if (bytes > this.maxBytes) fail('cursor byte quota exceeded', 'CODING_LIMIT_EXCEEDED')
    const token = randomBytes(24).toString('base64url')
    const page = this.selectPage(items, 0, limit, metadata, token, budget)
    if (page.nextOffset >= items.length) return { items: page.items, metadata }
    while (this.entries.size >= this.maxEntries || this.retainedBytes + bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.delete(oldest)
    }
    this.entries.set(token, {
      owner, query, items, offset: page.nextOffset, metadata, bytes, expiresAt: Date.now() + this.ttlMs,
    })
    this.retainedBytes += bytes
    return { items: page.items, metadata, nextCursor: token }
  }

  nextPage(owner: string, query: string, cursor: string, limit: number, budget?: CursorPageBudget<T, M>): CursorPage<T, M> {
    this.prune()
    const entry = this.entries.get(cursor)
    if (entry === undefined) fail('cursor is invalid or expired; rerun the query', 'CODING_INVALID_INPUT')
    if (entry.owner !== owner || entry.query !== query) {
      fail('cursor does not belong to this session and exact query', 'CODING_WORKSPACE_DENIED')
    }
    const page = this.selectPage(entry.items, entry.offset, limit, entry.metadata, cursor, budget)
    const items = page.items
    entry.offset = page.nextOffset
    entry.expiresAt = Date.now() + this.ttlMs
    this.entries.delete(cursor)
    if (entry.offset < entry.items.length) this.entries.set(cursor, entry)
    else this.retainedBytes = Math.max(0, this.retainedBytes - entry.bytes)
    return { items, metadata: entry.metadata, ...(entry.offset < entry.items.length ? { nextCursor: cursor } : {}) }
  }

  clear(): void {
    this.entries.clear()
    this.retainedBytes = 0
  }

  private selectPage(items: readonly T[], offset: number, limit: number, metadata: M, token: string, budget?: CursorPageBudget<T, M>): { items: T[]; nextOffset: number } {
    const end = Math.min(items.length, offset + limit)
    if (budget === undefined) return { items: items.slice(offset, end), nextOffset: end }
    const selected: T[] = []
    if (offset >= end) {
      let bytes: number
      try { bytes = budget.measure({ items: [], metadata }) } catch { fail('cursor page is not serializable', 'CODING_INTERNAL') }
      if (bytes > budget.maxBytes) fail('cursor page metadata exceeds the configured byte quota', 'CODING_LIMIT_EXCEEDED')
      return { items: selected, nextOffset: offset }
    }
    for (let index = offset; index < end; index += 1) {
      const candidate = [...selected, items[index] as T]
      const hasMore = index + 1 < items.length
      let bytes: number
      try {
        bytes = budget.measure({ items: candidate, metadata, ...(hasMore ? { nextCursor: token } : {}) })
      } catch {
        fail('cursor page is not serializable', 'CODING_INTERNAL')
      }
      if (bytes > budget.maxBytes) break
      selected.push(items[index] as T)
    }
    if (selected.length === 0 && offset < items.length) {
      fail(`cursor page byte quota ${budget.maxBytes} is too small for one normalized item`, 'CODING_LIMIT_EXCEEDED')
    }
    return { items: selected, nextOffset: offset + selected.length }
  }

  private delete(token: string): void {
    const entry = this.entries.get(token)
    if (entry === undefined) return
    this.entries.delete(token)
    this.retainedBytes = Math.max(0, this.retainedBytes - entry.bytes)
  }

  private prune(): void {
    const now = Date.now()
    for (const [token, entry] of this.entries) if (entry.expiresAt <= now) this.delete(token)
  }
}
