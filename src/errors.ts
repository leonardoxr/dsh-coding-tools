import { HarnessError } from '@deepseek-ai/dsh-llm'

export type CodingToolErrorCode =
  | 'CODING_INVALID_INPUT'
  | 'CODING_UNSUPPORTED'
  | 'CODING_WORKSPACE_DENIED'
  | 'CODING_NOT_OBSERVED'
  | 'CODING_STALE_VERSION'
  | 'CODING_LIMIT_EXCEEDED'
  | 'CODING_APPROVAL_DENIED'
  | 'CODING_PROCESS_FAILED'
  | 'CODING_PROTOCOL_FAILED'
  | 'CODING_CANCELLED'
  | 'CODING_INTERNAL'

export class CodingToolError extends HarnessError {
  declare readonly code: CodingToolErrorCode

  constructor(message: string, code: CodingToolErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'CodingToolError'
  }
}

export function fail(message: string, code: CodingToolErrorCode): never {
  throw new CodingToolError(message, code)
}

export function assertInput(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message, 'CODING_INVALID_INPUT')
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) fail('operation cancelled', 'CODING_CANCELLED')
}
