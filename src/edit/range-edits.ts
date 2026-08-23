import { assertInput, fail } from '../errors.js'
import type { LineInterval } from './observations.js'
import type { TextDocument } from './text-document.js'
import { normalizeReplacementEols } from './text-document.js'

export type RangeEdit =
  | { kind: 'replace'; startLine: number; endLine: number; replacement: string }
  | { kind: 'insert_before'; line: number; text: string }
  | { kind: 'insert_after'; line: number; text: string }
  | { kind: 'append'; text: string }
  | { kind: 'delete'; startLine: number; endLine: number }

export interface PreparedEdit {
  kind: RangeEdit['kind']
  start: number
  end: number
  replacement: string
  observedRange?: LineInterval
  changedLines: number
  summary: string
}

function integer(value: number, name: string): number {
  assertInput(Number.isSafeInteger(value) && value >= 1, `${name} must be a positive integer`)
  return value
}

function lineAt(document: TextDocument, lineNumber: number) {
  const line = document.lines[lineNumber - 1]
  assertInput(line !== undefined, `line ${lineNumber} exceeds total line count ${document.lines.length}`)
  return line
}

function exactKeys(operation: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(operation).filter(key => !allowed.includes(key))
  assertInput(unknown.length === 0, `unknown ${String(operation.kind)} operation field(s): ${unknown.join(', ')}`)
}

function ensureTrailingEol(text: string, eol: string): string {
  return text === '' || /(?:\r\n|\n|\r)$/u.test(text) ? text : text + eol
}

export function prepareRangeEdits(document: TextDocument, edits: readonly RangeEdit[]): PreparedEdit[] {
  const prepared = edits.map((operation): PreparedEdit => {
    assertInput(typeof operation === 'object' && operation !== null, 'every edit operation must be an object')
    const record = operation as unknown as Record<string, unknown>
    assertInput(typeof record.kind === 'string', 'every edit operation requires kind')
    switch (operation.kind) {
      case 'replace': {
        exactKeys(record, ['kind', 'startLine', 'endLine', 'replacement'])
        const startLine = integer(operation.startLine, 'startLine')
        const endLine = integer(operation.endLine, 'endLine')
        assertInput(startLine <= endLine, 'replace startLine must not exceed endLine')
        const start = lineAt(document, startLine)
        const end = lineAt(document, endLine)
        let replacement = normalizeReplacementEols(operation.replacement, document.dominantEol)
        if (end.eol !== '') replacement = ensureTrailingEol(replacement, end.eol)
        return {
          kind: operation.kind,
          start: start.start,
          end: end.eolEnd,
          replacement,
          observedRange: { start: startLine, end: endLine },
          changedLines: endLine - startLine + 1 + replacement.split(/\r\n|\n|\r/u).length - 1,
          summary: `replace ${startLine}-${endLine}`,
        }
      }
      case 'delete': {
        exactKeys(record, ['kind', 'startLine', 'endLine'])
        const startLine = integer(operation.startLine, 'startLine')
        const endLine = integer(operation.endLine, 'endLine')
        assertInput(startLine <= endLine, 'delete startLine must not exceed endLine')
        const start = lineAt(document, startLine)
        const end = lineAt(document, endLine)
        return {
          kind: operation.kind,
          start: start.start,
          end: end.eolEnd,
          replacement: '',
          observedRange: { start: startLine, end: endLine },
          changedLines: endLine - startLine + 1,
          summary: `delete ${startLine}-${endLine}`,
        }
      }
      case 'insert_before': {
        exactKeys(record, ['kind', 'line', 'text'])
        const lineNumber = integer(operation.line, 'line')
        const line = lineAt(document, lineNumber)
        assertInput(operation.text.length > 0, 'insert_before text must be non-empty')
        const eol = line.eol || document.dominantEol
        const replacement = ensureTrailingEol(normalizeReplacementEols(operation.text, document.dominantEol), eol)
        return {
          kind: operation.kind,
          start: line.start,
          end: line.start,
          replacement,
          observedRange: { start: lineNumber, end: lineNumber },
          changedLines: replacement.split(/\r\n|\n|\r/u).length - 1,
          summary: `insert before ${lineNumber}`,
        }
      }
      case 'insert_after': {
        exactKeys(record, ['kind', 'line', 'text'])
        const lineNumber = integer(operation.line, 'line')
        const line = lineAt(document, lineNumber)
        assertInput(operation.text.length > 0, 'insert_after text must be non-empty')
        const normalized = normalizeReplacementEols(operation.text, document.dominantEol)
        const replacement = line.eol === ''
          ? document.dominantEol + normalized
          : ensureTrailingEol(normalized, line.eol)
        return {
          kind: operation.kind,
          start: line.eolEnd,
          end: line.eolEnd,
          replacement,
          observedRange: { start: lineNumber, end: lineNumber },
          changedLines: Math.max(1, replacement.split(/\r\n|\n|\r/u).length - 1),
          summary: `insert after ${lineNumber}`,
        }
      }
      case 'append': {
        exactKeys(record, ['kind', 'text'])
        assertInput(operation.text.length > 0, 'append text must be non-empty')
        const normalized = normalizeReplacementEols(operation.text, document.dominantEol)
        const separator = document.body === '' || /(?:\r\n|\n|\r)$/u.test(document.body) ? '' : document.dominantEol
        const replacement = separator + normalized
        return {
          kind: operation.kind,
          start: document.body.length,
          end: document.body.length,
          replacement,
          changedLines: Math.max(1, replacement.split(/\r\n|\n|\r/u).length),
          summary: 'append',
        }
      }
      default:
        fail(`unsupported edit kind: ${String((operation as { kind?: unknown }).kind)}`, 'CODING_INVALID_INPUT')
    }
  })

  prepared.sort((a, b) => a.start - b.start || a.end - b.end || a.kind.localeCompare(b.kind))
  for (let index = 1; index < prepared.length; index += 1) {
    const previous = prepared[index - 1]
    const current = prepared[index]
    if (previous === undefined || current === undefined) continue
    const overlaps = current.start < previous.end || current.start === previous.start
    if (overlaps) fail(`edit operations overlap or share an insertion point: ${previous.summary}; ${current.summary}`, 'CODING_INVALID_INPUT')
  }
  return prepared
}

export function applyPreparedEdits(body: string, edits: readonly PreparedEdit[]): string {
  let output = body
  for (const edit of edits.slice().sort((a, b) => b.start - a.start || b.end - a.end)) {
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end)
  }
  return output
}

export function changedByteCount(body: string, edits: readonly PreparedEdit[]): number {
  return edits.reduce((total, edit) => total
    + Buffer.byteLength(body.slice(edit.start, edit.end), 'utf8')
    + Buffer.byteLength(edit.replacement, 'utf8'), 0)
}

export function formatOperationDiff(document: TextDocument, edits: readonly PreparedEdit[]): string {
  return edits.map(edit => {
    const oldText = document.body.slice(edit.start, edit.end)
    const oldLines = oldText === '' ? [] : oldText.replace(/(?:\r\n|\n|\r)$/u, '').split(/\r\n|\n|\r/u)
    const newLines = edit.replacement === '' ? [] : edit.replacement.replace(/(?:\r\n|\n|\r)$/u, '').split(/\r\n|\n|\r/u)
    return [
      `@@ ${edit.summary} @@`,
      ...oldLines.map(line => `-${line}`),
      ...newLines.map(line => `+${line}`),
    ].join('\n')
  }).join('\n')
}
