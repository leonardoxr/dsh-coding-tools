import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { fail, throwIfAborted } from '../errors.js'
import { ownerId } from './workspace-authority.js'

const HOST_PLATFORM: NodeJS.Platform = process.platform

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
  allowWindowsPartialReadOnlyProcessConfinement?: boolean
}

export interface ApprovedProcessPlan {
  argv: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  timeoutMs: number
  maxOutputBytes: number
  originalExecutable: string
  confinement: 'full' | 'partial'
}

export function acceptsReadOnlyConfinement(input: {
  enforcement: unknown
  allowWindowsPartialReadOnlyProcessConfinement: boolean
  policyMode: unknown
  platform: NodeJS.Platform
}): boolean {
  if (input.policyMode !== 'read-only') return false
  if (input.enforcement === 'full') return true
  return input.enforcement === 'partial'
    && input.allowWindowsPartialReadOnlyProcessConfinement
    && input.platform === 'win32'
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
  throwIfAborted(signal)

  const resolved = ctx.sandboxPolicy.resolve({ session: agent.session, mode: 'read-only' })
  if (resolved.mode !== 'read-only') {
    fail(`${request.toolName} could not force read-only process policy`, 'CODING_WORKSPACE_DENIED')
  }
  const policy: SandboxPolicy = { ...resolved, mode: 'read-only' }
  const confined = ctx.sandbox.confine(originalArgv, policy)
  const allowPartial = request.allowWindowsPartialReadOnlyProcessConfinement === true
  if (!acceptsReadOnlyConfinement({
    enforcement: confined.enforcement,
    allowWindowsPartialReadOnlyProcessConfinement: allowPartial,
    policyMode: policy.mode,
    platform: HOST_PLATFORM,
  })) {
    const optInHint = HOST_PLATFORM === 'win32' && confined.enforcement === 'partial'
      ? '; a trusted operator may explicitly enable processPolicy.allowWindowsPartialReadOnlyProcessConfinement with reduced isolation'
      : ''
    fail(`${request.toolName} requires full read-only process confinement${optInHint}`, 'CODING_WORKSPACE_DENIED')
  }
  const confinement = confined.enforcement === 'full' ? 'full' : 'partial'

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
        ...(confinement === 'partial'
          ? ['SECURITY WARNING: this launch will use operator-approved partial Windows restricted-token confinement; writable-by-Everyone and NTFS hard-link edge cases are not fully isolated, and FAT-class targets outside granted roots remain writable.']
          : []),
        `Exact argv: ${planSummary(originalArgv)}`,
      ].join(' '),
    })
    if (decision !== 'allowed-once') {
      fail(`${request.toolName} process approval was not granted (${decision})`, 'CODING_APPROVAL_DENIED')
    }
  }
  throwIfAborted(signal)
  return {
    argv: confined.argv,
    cwd: request.cwd,
    env: request.env,
    timeoutMs: request.timeoutMs,
    maxOutputBytes: request.maxOutputBytes,
    originalExecutable: executable,
    confinement,
  }
}
