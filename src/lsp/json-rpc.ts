import type { Readable, Writable } from 'node:stream'
import { CodingToolError, fail } from '../errors.js'

interface JsonRpcMessage {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
  result?: unknown
  error?: unknown
}

interface PendingRequest {
  resolve(value: unknown): void
  reject(reason: unknown): void
  timeout: ReturnType<typeof setTimeout>
  signal: AbortSignal
  abort(): void
}

export interface JsonRpcLimits {
  maxHeaderBytes: number
  maxFrameBytes: number
  maxPendingRequests: number
  maxEventQueue: number
  maxJsonDepth: number
  requestTimeoutMs: number
}

export interface JsonRpcHandlers {
  onNotification(method: string, params: unknown): void | Promise<void>
  onRequest(method: string, params: unknown): unknown | Promise<unknown>
  onFatal(error: Error): void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function assertJsonDepth(value: unknown, maxDepth: number): void {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }]
  let nodes = 0
  while (stack.length > 0) {
    const item = stack.pop()
    if (item === undefined) break
    nodes += 1
    if (nodes > 100_000) fail('JSON-RPC message exceeds structural node limit', 'CODING_PROTOCOL_FAILED')
    if (item.depth > maxDepth) fail('JSON-RPC message exceeds nesting depth limit', 'CODING_PROTOCOL_FAILED')
    if (Array.isArray(item.value)) {
      for (const child of item.value) stack.push({ value: child, depth: item.depth + 1 })
    } else if (typeof item.value === 'object' && item.value !== null) {
      for (const child of Object.values(item.value)) stack.push({ value: child, depth: item.depth + 1 })
    }
  }
}

export class JsonRpcConnection {
  private buffer = Buffer.alloc(0)
  private expectedBodyBytes: number | undefined
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private queuedEvents = 0
  private closed = false
  private writeChain: Promise<void> = Promise.resolve()
  private eventChain: Promise<void> = Promise.resolve()

  private readonly onDataBound = (chunk: Buffer | string) => this.onData(chunk)
  private readonly onEndBound = () => this.fatal(new CodingToolError('language server stdout closed', 'CODING_PROTOCOL_FAILED'))
  private readonly onErrorBound = (error: Error) => this.fatal(new CodingToolError('language server stdout failed', 'CODING_PROTOCOL_FAILED', { cause: error }))

  constructor(
    private readonly input: Writable,
    private readonly output: Readable,
    private readonly limits: JsonRpcLimits,
    private readonly handlers: JsonRpcHandlers,
  ) {
    output.on('data', this.onDataBound)
    output.once('end', this.onEndBound)
    output.once('error', this.onErrorBound)
  }

  async request<T>(method: string, params: unknown, signal: AbortSignal, timeoutMs = this.limits.requestTimeoutMs): Promise<T> {
    if (this.closed) fail('language server connection is closed', 'CODING_PROTOCOL_FAILED')
    if (this.pending.size >= this.limits.maxPendingRequests) fail('language server pending-request limit reached', 'CODING_LIMIT_EXCEEDED')
    if (signal.aborted) fail('language server request cancelled', 'CODING_CANCELLED')
    const id = this.nextId
    this.nextId += 1
    const promise = new Promise<T>((resolve, reject) => {
      const abort = () => {
        this.pending.delete(id)
        clearTimeout(timeout)
        void this.notify('$/cancelRequest', { id }).catch(() => undefined)
        reject(new CodingToolError('language server request cancelled', 'CODING_CANCELLED'))
      }
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        signal.removeEventListener('abort', abort)
        void this.notify('$/cancelRequest', { id }).catch(() => undefined)
        reject(new CodingToolError(`language server request timed out after ${timeoutMs} ms`, 'CODING_LIMIT_EXCEEDED'))
      }, timeoutMs)
      signal.addEventListener('abort', abort, { once: true })
      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timeout,
        signal,
        abort,
      })
    })
    try {
      await this.send({ jsonrpc: '2.0', id, method, params })
    } catch (error) {
      const pending = this.pending.get(id)
      if (pending !== undefined) this.finishPending(id, pending, error, true)
      throw error
    }
    return promise
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.send({ jsonrpc: '2.0', method, params })
  }

  async dispose(reason = 'language server connection disposed'): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.detach()
    const error = new CodingToolError(reason, 'CODING_PROTOCOL_FAILED')
    for (const [id, pending] of this.pending) this.finishPending(id, pending, error, true)
    try {
      await this.writeChain
    } catch {
      // Existing callers already received the write failure.
    }
  }

  private send(message: unknown): Promise<void> {
    if (this.closed) return Promise.reject(new CodingToolError('language server connection is closed', 'CODING_PROTOCOL_FAILED'))
    const body = Buffer.from(JSON.stringify(message), 'utf8')
    if (body.byteLength > this.limits.maxFrameBytes) {
      return Promise.reject(new CodingToolError('outgoing JSON-RPC frame exceeds configured limit', 'CODING_LIMIT_EXCEEDED'))
    }
    const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii')
    const frame = Buffer.concat([header, body])
    const write = async () => {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new CodingToolError('language server stdin write timed out', 'CODING_PROTOCOL_FAILED')), 2_000)
        this.input.write(frame, error => {
          clearTimeout(timeout)
          if (error === null || error === undefined) resolve()
          else reject(error)
        })
      })
    }
    this.writeChain = this.writeChain.then(write)
    void this.writeChain.catch(error => this.fatal(error instanceof Error ? error : new Error(String(error))))
    return this.writeChain
  }

  private onData(chunk: Buffer | string): void {
    if (this.closed) return
    try {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      if (this.buffer.byteLength + bytes.byteLength > this.limits.maxHeaderBytes + this.limits.maxFrameBytes) {
        fail('JSON-RPC transport chunk exceeds configured frame bounds', 'CODING_PROTOCOL_FAILED')
      }
      this.buffer = Buffer.concat([this.buffer, bytes])
      this.parseFrames()
    } catch (error) {
      this.fatal(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private parseFrames(): void {
    while (!this.closed) {
      if (this.expectedBodyBytes === undefined) {
        const headerEnd = this.buffer.indexOf('\r\n\r\n')
        if (headerEnd < 0) {
          if (this.buffer.byteLength > this.limits.maxHeaderBytes) fail('JSON-RPC header exceeds configured limit', 'CODING_PROTOCOL_FAILED')
          return
        }
        if (headerEnd > this.limits.maxHeaderBytes) fail('JSON-RPC header exceeds configured limit', 'CODING_PROTOCOL_FAILED')
        const headerText = this.buffer.subarray(0, headerEnd).toString('ascii')
        this.buffer = this.buffer.subarray(headerEnd + 4)
        const lengths = headerText.split('\r\n').flatMap(line => {
          const match = /^Content-Length:\s*(\d+)\s*$/iu.exec(line)
          return match?.[1] === undefined ? [] : [Number(match[1])]
        })
        if (lengths.length !== 1 || !Number.isSafeInteger(lengths[0]) || (lengths[0] ?? 0) < 0) {
          fail('JSON-RPC frame requires exactly one valid Content-Length header', 'CODING_PROTOCOL_FAILED')
        }
        const length = lengths[0] ?? 0
        if (length > this.limits.maxFrameBytes) fail('JSON-RPC frame exceeds configured content limit', 'CODING_PROTOCOL_FAILED')
        this.expectedBodyBytes = length
      }
      if (this.buffer.byteLength < this.expectedBodyBytes) return
      const body = this.buffer.subarray(0, this.expectedBodyBytes)
      this.buffer = this.buffer.subarray(this.expectedBodyBytes)
      this.expectedBodyBytes = undefined
      let message: JsonRpcMessage
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
        message = JSON.parse(text) as JsonRpcMessage
      } catch (cause) {
        throw new CodingToolError('language server emitted invalid JSON', 'CODING_PROTOCOL_FAILED', { cause })
      }
      assertJsonDepth(message, this.limits.maxJsonDepth)
      this.dispatch(message)
    }
  }

  private dispatch(message: JsonRpcMessage): void {
    if (message.jsonrpc !== '2.0') fail('language server emitted a non-2.0 JSON-RPC message', 'CODING_PROTOCOL_FAILED')
    if (typeof message.method === 'string') {
      this.queueEvent(async () => {
        if (message.id === undefined) {
          await this.handlers.onNotification(message.method as string, message.params)
          return
        }
        try {
          const result = await this.handlers.onRequest(message.method as string, message.params)
          await this.send({ jsonrpc: '2.0', id: message.id, result: result ?? null })
        } catch (error) {
          await this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: errorMessage(error) } })
        }
      })
      return
    }
    if (typeof message.id !== 'number') return
    const pending = this.pending.get(message.id)
    if (pending === undefined) return
    if (message.error !== undefined) {
      this.finishPending(message.id, pending, new CodingToolError(`language server request failed: ${errorMessage(message.error)}`, 'CODING_PROTOCOL_FAILED'), true)
    } else {
      this.finishPending(message.id, pending, message.result, false)
    }
  }

  private queueEvent(callback: () => Promise<void>): void {
    if (this.queuedEvents >= this.limits.maxEventQueue) {
      fail('language server event queue exceeded configured limit', 'CODING_LIMIT_EXCEEDED')
    }
    this.queuedEvents += 1
    this.eventChain = this.eventChain.then(callback)
    void this.eventChain.catch(error => this.fatal(error instanceof Error ? error : new Error(String(error)))).finally(() => {
      this.queuedEvents -= 1
    })
  }

  private finishPending(id: number, pending: PendingRequest, value: unknown, reject: boolean): void {
    this.pending.delete(id)
    clearTimeout(pending.timeout)
    pending.signal.removeEventListener('abort', pending.abort)
    if (reject) pending.reject(value)
    else pending.resolve(value)
  }

  private fatal(error: Error): void {
    if (this.closed) return
    this.closed = true
    this.detach()
    for (const [id, pending] of this.pending) this.finishPending(id, pending, error, true)
    this.handlers.onFatal(error)
  }

  private detach(): void {
    this.output.removeListener('data', this.onDataBound)
    this.output.removeListener('end', this.onEndBound)
    this.output.removeListener('error', this.onErrorBound)
  }
}
