import { describe, expect, it } from 'vitest'
import { decodeDocument, digestBytes, encodeDocumentBody } from '../src/edit/text-document.js'

describe('text document fidelity', () => {
  it('preserves UTF-8 BOM and detects dominant CRLF', () => {
    const bytes = Buffer.from('\uFEFFalpha\r\nbeta\r\n', 'utf8')
    const document = decodeDocument(bytes)
    expect(document.bom).toBe(true)
    expect(document.body).toBe('alpha\r\nbeta\r\n')
    expect(document.lines.map(line => line.text)).toEqual(['alpha', 'beta', ''])
    expect(document.dominantEol).toBe('\r\n')
    expect(Buffer.from(encodeDocumentBody(document, document.body))).toEqual(bytes)
  })

  it('rejects invalid UTF-8 and binary NUL content', () => {
    expect(() => decodeDocument(Uint8Array.from([0xc3, 0x28]))).toThrow(/UTF-8/u)
    expect(() => decodeDocument(Buffer.from('a\0b'))).toThrow(/binary/u)
  })

  it('uses stable, nontrivial exact-byte version tokens', () => {
    const first = digestBytes(Buffer.from('same'))
    expect(first).toHaveLength(27)
    expect(digestBytes(Buffer.from('same'))).toBe(first)
    expect(digestBytes(Buffer.from('different'))).not.toBe(first)
  })
})
