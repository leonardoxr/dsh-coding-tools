import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { JsonRpcConnection } from '../src/lsp/json-rpc.js'

function frame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value))
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body])
}

function connection() {
  const input = new PassThrough()
  const output = new PassThrough()
  const writes: Buffer[] = []
  input.on('data', chunk => writes.push(Buffer.from(chunk as Buffer)))
  const onFatal = vi.fn()
  const onNotification = vi.fn()
  const onRequest = vi.fn(async (method: string) => method === 'workspace/applyEdit'
    ? { applied: false, failureReason: 'read-only' }
    : null)
  const rpc = new JsonRpcConnection(input, output, {
    maxHeaderBytes: 128, maxFrameBytes: 1_024, maxPendingRequests: 4, maxEventQueue: 4, maxJsonDepth: 16, requestTimeoutMs: 1_000,
  }, { onFatal, onNotification, onRequest })
  return { rpc, input, output, writes, onFatal, onNotification, onRequest }
}

describe('bounded JSON-RPC framing', () => {
  it('awaits framed requests and handles fragmented responses', async () => {
    const state = connection()
    const pending = state.rpc.request<{ ok: boolean }>('example', { value: 1 }, new AbortController().signal)
    await new Promise(resolve => setImmediate(resolve))
    const sent = Buffer.concat(state.writes).toString('utf8')
    expect(sent).toContain('Content-Length:')
    const response = frame({ jsonrpc: '2.0', id: 1, result: { ok: true } })
    state.output.write(response.subarray(0, 7))
    state.output.write(response.subarray(7))
    await expect(pending).resolves.toEqual({ ok: true })
    await state.rpc.dispose()
  })

  it('returns explicit read-only rejection to server applyEdit requests', async () => {
    const state = connection()
    state.output.write(frame({ jsonrpc: '2.0', id: 9, method: 'workspace/applyEdit', params: { edit: {} } }))
    await new Promise(resolve => setImmediate(resolve))
    expect(state.onRequest).toHaveBeenCalledWith('workspace/applyEdit', { edit: {} })
    expect(Buffer.concat(state.writes).toString('utf8')).toContain('\"applied\":false')
    await state.rpc.dispose()
  })

  it('fails closed on oversized or malformed headers', async () => {
    const state = connection()
    state.output.write(Buffer.from('X'.repeat(129)))
    await new Promise(resolve => setImmediate(resolve))
    expect(state.onFatal).toHaveBeenCalledOnce()
  })

  it('rejects over-depth JSON before dispatch', async () => {
    const state = connection()
    let nested: unknown = null
    for (let index = 0; index < 20; index += 1) nested = [nested]
    state.output.write(frame({ jsonrpc: '2.0', method: 'deep', params: nested }))
    await new Promise(resolve => setImmediate(resolve))
    expect(state.onFatal).toHaveBeenCalledOnce()
    expect(state.onNotification).not.toHaveBeenCalled()
  })

  it('rejects giant aggregate chunks before concatenating them', async () => {
    const state = connection()
    state.output.write(Buffer.alloc(1_153, 0x20))
    await new Promise(resolve => setImmediate(resolve))
    expect(state.onFatal).toHaveBeenCalledOnce()
  })

  it('rejects malformed UTF-8 instead of accepting replacement characters', async () => {
    const state = connection()
    state.output.write(Buffer.concat([Buffer.from('Content-Length: 1\r\n\r\n'), Buffer.from([0xff])]))
    await new Promise(resolve => setImmediate(resolve))
    expect(state.onFatal).toHaveBeenCalledOnce()
    expect(state.onNotification).not.toHaveBeenCalled()
  })
})
