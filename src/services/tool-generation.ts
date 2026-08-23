import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { CodingToolError, throwIfAborted } from '../errors.js'

export type AsyncDisposer = () => void | Promise<void>

export interface ToolLifecycleSink {
  registration(dispose: AsyncDisposer): void
  resource(dispose: AsyncDisposer): void
}

export interface ToolExecutionOptions {
  preserveResultAfterAbort?: boolean
}

export interface ToolExecutionScope {
  run<T>(exec: ToolRunContext, operation: (scoped: ToolRunContext) => Promise<T>, options?: ToolExecutionOptions): Promise<T>
}

export const directToolExecution: ToolExecutionScope = {
  run: (exec, operation) => operation(exec),
}

export class ToolGeneration implements ToolExecutionScope {
  private readonly lifecycle = new AbortController()
  private readonly calls = new Set<Promise<unknown>>()
  private closed = false

  run<T>(exec: ToolRunContext, operation: (scoped: ToolRunContext) => Promise<T>, options: ToolExecutionOptions = {}): Promise<T> {
    if (this.closed) {
      return Promise.reject(new CodingToolError('coding-tools configuration changed; retry with the current tool set', 'CODING_CANCELLED'))
    }
    const signal = AbortSignal.any([exec.signal, this.lifecycle.signal])
    const scoped = {
      ...exec,
      signal,
      deferContext: exec.deferContext.bind(exec),
      concludeTurn: exec.concludeTurn.bind(exec),
    } as ToolRunContext
    let call!: Promise<T>
    call = (async () => {
      throwIfAborted(signal)
      try {
        const value = await operation(scoped)
        if (options.preserveResultAfterAbort !== true) throwIfAborted(signal)
        return value
      } catch (error) {
        if (options.preserveResultAfterAbort !== true) throwIfAborted(signal)
        throw error
      }
    })().finally(() => this.calls.delete(call))
    this.calls.add(call)
    return call
  }

  beginClose(): void {
    if (this.closed) return
    this.closed = true
    this.lifecycle.abort(new CodingToolError('coding-tools configuration changed', 'CODING_CANCELLED'))
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.calls])
  }
}
