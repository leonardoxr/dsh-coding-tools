import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { CodingToolError, fail, throwIfAborted } from '../errors.js'

export interface TextLine {
  number: number
  text: string
  start: number
  end: number
  eol: string
  eolEnd: number
}

export interface TextDocument {
  text: string
  body: string
  bom: boolean
  lines: TextLine[]
  dominantEol: string
}

export interface StableFile {
  target: FsTarget
  info: FsInfo
  bytes: Uint8Array
  version: string
  document: TextDocument
}

export function digestBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest().subarray(0, 20).toString('base64url')
}

export function decodeDocument(bytes: Uint8Array): TextDocument {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch (cause) {
    throw new CodingToolError('file is not valid UTF-8 text', 'CODING_UNSUPPORTED', { cause })
  }
  if (text.includes('\0')) fail('file appears to be binary text (contains NUL)', 'CODING_UNSUPPORTED')
  const bom = text.startsWith('\uFEFF')
  const body = bom ? text.slice(1) : text
  const lines: TextLine[] = []
  const eolCounts = new Map<string, number>()
  const matcher = /\r\n|\n|\r/gu
  let start = 0
  for (let match = matcher.exec(body); match !== null; match = matcher.exec(body)) {
    const eol = match[0]
    const end = match.index
    lines.push({ number: lines.length + 1, text: body.slice(start, end), start, end, eol, eolEnd: end + eol.length })
    eolCounts.set(eol, (eolCounts.get(eol) ?? 0) + 1)
    start = end + eol.length
  }
  lines.push({ number: lines.length + 1, text: body.slice(start), start, end: body.length, eol: '', eolEnd: body.length })
  let dominantEol = '\n'
  let dominantCount = 0
  for (const [eol, count] of eolCounts) {
    if (count > dominantCount) {
      dominantEol = eol
      dominantCount = count
    }
  }
  return { text, body, bom, lines, dominantEol }
}

export function encodeDocumentBody(document: TextDocument, body: string): Uint8Array {
  return Buffer.from(`${document.bom ? '\uFEFF' : ''}${body}`, 'utf8')
}

export function normalizeReplacementEols(value: string, eol: string): string {
  return value.replace(/\r\n|\n|\r/gu, eol)
}

export async function readStableFile(
  ctx: Context,
  exec: ToolRunContext,
  target: FsTarget,
  maxBytes: number,
  initialInfo?: FsInfo,
): Promise<StableFile> {
  throwIfAborted(exec.signal)
  const before = initialInfo ?? await ctx.fs.stat(target, exec.signal)
  if (before === undefined || before.type !== 'file') fail('file is no longer a regular file', 'CODING_STALE_VERSION')
  if (before.size !== undefined && before.size > maxBytes) {
    fail(`file exceeds the configured ${maxBytes}-byte exact-read limit`, 'CODING_LIMIT_EXCEEDED')
  }
  const bytes = await ctx.fs.readBytes(target, exec.signal, maxBytes)
  const after = await ctx.fs.stat(target, exec.signal)
  if (after === undefined || after.type !== 'file' || String(after.version) !== String(before.version)) {
    fail('file changed while it was being read; retry', 'CODING_STALE_VERSION')
  }
  throwIfAborted(exec.signal)
  return { target, info: after, bytes, version: digestBytes(bytes), document: decodeDocument(bytes) }
}
