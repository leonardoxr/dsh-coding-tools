import { describe, expect, it } from 'vitest'
import { CursorStore } from '../src/pagination/cursor-store.js'

describe('cursor ownership and query binding', () => {
  it('paginates without skip prefixes and binds continuations to owner and query', () => {
    const store = new CursorStore<number, { source: string }>(60_000, 4)
    const first = store.firstPage('owner-a', 'query-a', [1, 2, 3, 4], { source: 'test' }, 2)
    expect(first.items).toEqual([1, 2])
    expect(first.nextCursor).toBeTypeOf('string')
    expect(() => store.nextPage('owner-b', 'query-a', first.nextCursor!, 1)).toThrow(/does not belong/u)
    expect(() => store.nextPage('owner-a', 'query-b', first.nextCursor!, 1)).toThrow(/does not belong/u)
    const second = store.nextPage('owner-a', 'query-a', first.nextCursor!, 1)
    expect(second.items).toEqual([3])
    const third = store.nextPage('owner-a', 'query-a', second.nextCursor!, 2)
    expect(third.items).toEqual([4])
    expect(third.nextCursor).toBeUndefined()
  })
})
