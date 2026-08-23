import { describe, expect, it } from 'vitest'
import { applyPreparedEdits, prepareRangeEdits } from '../src/edit/range-edits.js'
import { decodeDocument } from '../src/edit/text-document.js'

function apply(source: string, edits: Parameters<typeof prepareRangeEdits>[1]): string {
  const document = decodeDocument(Buffer.from(source))
  return applyPreparedEdits(document.body, prepareRangeEdits(document, edits))
}

describe('range edit semantics', () => {
  it('replaces whole lines without changing CRLF style or trailing shape', () => {
    expect(apply('a\r\nb\r\nc', [{ kind: 'replace', startLine: 2, endLine: 2, replacement: 'B' }]))
      .toBe('a\r\nB\r\nc')
  })

  it('deletes, inserts before, inserts after, and appends deterministically', () => {
    expect(apply('a\r\nb\r\nc', [{ kind: 'delete', startLine: 2, endLine: 2 }])).toBe('a\r\nc')
    expect(apply('a\r\nb\r\nc', [{ kind: 'insert_before', line: 2, text: 'x\ny' }])).toBe('a\r\nx\r\ny\r\nb\r\nc')
    expect(apply('a\r\nb\r\nc', [{ kind: 'insert_after', line: 2, text: 'x' }])).toBe('a\r\nb\r\nx\r\nc')
    expect(apply('a\r\nb\r\nc', [{ kind: 'append', text: 'z' }])).toBe('a\r\nb\r\nc\r\nz')
  })

  it('applies disjoint operations against one original coordinate space', () => {
    expect(apply('a\nb\nc\nd', [
      { kind: 'replace', startLine: 1, endLine: 1, replacement: 'A' },
      { kind: 'replace', startLine: 4, endLine: 4, replacement: 'D' },
    ])).toBe('A\nb\nc\nD')
  })

  it('rejects overlaps, duplicate insertion points, unknown fields, and invalid lines', () => {
    const document = decodeDocument(Buffer.from('a\nb\nc'))
    expect(() => prepareRangeEdits(document, [
      { kind: 'replace', startLine: 1, endLine: 2, replacement: 'x' },
      { kind: 'delete', startLine: 2, endLine: 3 },
    ])).toThrow(/overlap/u)
    expect(() => prepareRangeEdits(document, [
      { kind: 'insert_before', line: 2, text: 'x' },
      { kind: 'insert_before', line: 2, text: 'y' },
    ])).toThrow(/insertion point/u)
    expect(() => prepareRangeEdits(document, [
      { kind: 'delete', startLine: 99, endLine: 99 },
    ])).toThrow(/total line count/u)
    const unknown = { kind: 'append', text: 'x', surprise: true } as never
    expect(() => prepareRangeEdits(document, [unknown])).toThrow(/unknown/u)
  })
})
