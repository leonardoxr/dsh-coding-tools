import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { fail, throwIfAborted } from '../errors.js'
import { ownerId } from './workspace-authority.js'

export interface ReadOnlyProcessRequest {
  toolName: string
  executable: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  reason: string
  timeoutMs: number
  timeoutLabel?: string
  lifetime?: string
  signal?: AbortSignal
  maxOutputBytes: number
  approvalRequired?: boolean
}

export interface ApprovedProcessPlan {
  argv: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  timeoutMs: number
  maxOutputBytes: number
  originalExecutable: string
}

function planSummary(argv: readonly string[]): string {
  const serialized = JSON.stringify(argv)
  const digest = createHash('sha256').update(serialized).digest('hex').slice(0, 24)
  if (serialized.length <= 3_000) return serialized
  return `${serialized.slice(0, 3_000)}… [argv sha256/96=${digest}, ${argv.length} entries]`
}

export async function approveReadOnlyProcess(
  ctx: Context,
  exec: ToolRunContext,
  request: ReadOnlyProcessRequest,
): Promise<ApprovedProcessPlan> {
  const signal = request.signal ?? exec.signal
  throwIfAborted(signal)
  const agent = exec.agent
  if (agent === undefined) fail(`${request.toolName} requires a live agent for process policy`, 'CODING_UNSUPPORTED')
  const executable = await ctx.subprocess.resolveExecutable(request.executable, request.env, signal)
  const originalArgv = [executable, ...request.args]
  if (request.approvalRequired !== false) {
    const decision = await ctx.approval.request({
      agent,
      toolName: request.toolName,
      callId: exec.callId,
      signal,
      reason: [
        request.reason,
        `Owner: ${ownerId(exec)}.`,
        `Working directory: ${request.cwd}.`,
        `Environment allowlist: ${Object.keys(request.env).sort().join(', ') || '(none)'}.`,
        `${request.timeoutLabel ?? 'Execution timeout'}: ${request.timeoutMs} ms; output cap: ${request.maxOutputBytes} bytes.`,
        ...(request.lifetime === undefined ? [] : [`Lifetime: ${request.lifetime}.`]),
        `Exact argv: ${planSummary(originalArgv)}`,
      ].join(' '),
    })
    if (decision !== 'allowed-once') {
      fail(`${request.toolName} process approval was not granted (${decision})`, 'CODING_APPROVAL_DENIED')
    }
  }
  throwIfAborted(signal)
  const resolved = ctx.sandboxPolicy.resolve({ session: agent.session, mode: 'read-only' })
  if (resolved.mode !== 'read-only') {
    fail(`${request.toolName} could not force read-only process policy`, 'CODING_WORKSPACE_DENIED')
  }
  const policy: SandboxPolicy = { ...resolved, mode: 'read-only' }
  const confined = ctx.sandbox.confine(originalArgv, policy)
  if (confined.enforcement !== 'full') {
    fail(`${request.toolName} requires full read-only process confinement`, 'CODING_WORKSPACE_DENIED')
  }
  return {
    argv: confined.argv,
    cwd: request.cwd,
    env: request.env,
    timeoutMs: request.timeoutMs,
    maxOutputBytes: request.maxOutputBytes,
    originalExecutable: executable,
  }
}
