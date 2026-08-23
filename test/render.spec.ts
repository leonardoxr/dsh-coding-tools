import { describe, expect, it } from 'vitest'
import { capUtf8 } from '../src/render.js'

describe('UTF-8 renderer bounds', () => {
  it('never splits multibyte text or exceeds the byte ceiling', () => {
    for (const maxBytes of [1, 2, 3, 4, 5, 8, 16]) {
      const value = capUtf8('alpha 🙂 beta 世界', maxBytes)
      expect(Buffer.byteLength(value, 'utf8')).toBeLessThanOrEqual(maxBytes)
      expect(value).not.toContain('�')
    }
  })
})
