export function capUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.byteLength <= maxBytes) return value
  const marker = Buffer.from('…', 'utf8')
  if (maxBytes <= marker.byteLength) return '.'.repeat(Math.max(0, maxBytes))
  let end = maxBytes - marker.byteLength
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8') + '…'
}
