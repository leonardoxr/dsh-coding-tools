import { relative } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { assertInput, fail, throwIfAborted } from '../errors.js'

export interface WorkspaceTarget {
  cwd: string
  root: FsTarget
  target: FsTarget
  info: FsInfo
  displayPath: string
}

export function ownerId(exec: ToolRunContext): string {
  const id = exec.agent?.session.id
  if (id === undefined) fail('this tool requires a live agent session', 'CODING_UNSUPPORTED')
  return String(id)
}

export function sessionCwd(exec: ToolRunContext): string {
  const cwd = exec.agent?.session.header.cwd
  if (cwd === undefined || cwd.trim() === '') {
    fail('this tool requires an agent session with a workspace cwd', 'CODING_WORKSPACE_DENIED')
  }
  return cwd
}

function validatePathInput(input: string): void {
  assertInput(input.length > 0, 'file path must be non-empty')
  assertInput(!input.includes('\0'), 'file path must not contain NUL bytes')
  assertInput(!/^file:/iu.test(input), 'file URIs are not accepted; pass a workspace path')
  if (process.platform === 'win32') {
    assertInput(!input.startsWith('\\\\'), 'Windows UNC, device, and namespace paths are not accepted')
    const withoutDrive = /^[A-Za-z]:/u.test(input) ? input.slice(2) : input
    assertInput(!withoutDrive.includes(':'), 'Windows alternate data streams are not accepted')
  }
}

function shortDisplayPath(ctx: Context, root: FsTarget, target: FsTarget): string {
  try {
    const value = relative(ctx.fs.processPath(root), ctx.fs.processPath(target))
    if (value !== '' && value !== '..' && !value.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
      return value.replaceAll('\\', '/')
    }
  } catch {
    // Remote providers may not expose paths compatible with the host path module.
  }
  return target.displayPath
}

export async function resolveWorkspaceEntry(
  ctx: Context,
  exec: ToolRunContext,
  input: string,
): Promise<WorkspaceTarget> {
  validatePathInput(input)
  throwIfAborted(exec.signal)
  const cwd = sessionCwd(exec)
  const root = await ctx.fs.resolve(cwd, { cwd, signal: exec.signal })
  const rootInfo = await ctx.fs.stat(root, exec.signal)
  if (rootInfo?.type !== 'directory') {
    fail('session workspace is not an accessible directory', 'CODING_WORKSPACE_DENIED')
  }
  const pathInfo = await ctx.fs.lstat(input, { cwd }, exec.signal)
  if (pathInfo?.type === 'symlink') {
    fail(`symbolic-link paths are not accepted: ${input}`, 'CODING_WORKSPACE_DENIED')
  }
  const target = await ctx.fs.resolve(input, { cwd, signal: exec.signal })
  if (!ctx.fs.contains(root, target)) {
    fail(`path escapes the session workspace: ${input}`, 'CODING_WORKSPACE_DENIED')
  }
  const info = await ctx.fs.stat(target, exec.signal)
  if (info === undefined) fail(`path not found: ${input}`, 'CODING_INVALID_INPUT')
  if (info.type === 'other') fail(`path is not a regular file or directory: ${input}`, 'CODING_INVALID_INPUT')
  return { cwd, root, target, info, displayPath: shortDisplayPath(ctx, root, target) }
}

export async function resolveWorkspaceFile(
  ctx: Context,
  exec: ToolRunContext,
  input: string,
): Promise<WorkspaceTarget> {
  const resolved = await resolveWorkspaceEntry(ctx, exec, input)
  if (resolved.info.type !== 'file') fail(`path is not a regular file: ${input}`, 'CODING_INVALID_INPUT')
  return resolved
}

export async function revalidateWorkspaceTarget(
  ctx: Context,
  exec: ToolRunContext,
  input: string,
  expectedTarget: FsTarget,
): Promise<WorkspaceTarget> {
  const resolved = await resolveWorkspaceFile(ctx, exec, input)
  if (String(resolved.target.targetKey) !== String(expectedTarget.targetKey)) {
    fail('file identity changed before mutation; reread the file', 'CODING_STALE_VERSION')
  }
  return resolved
}
