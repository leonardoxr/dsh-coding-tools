import type { Context } from '@deepseek-ai/cordis'
import type { FsWriteIntent } from '@deepseek-ai/dsh-fs'
import { approveEscalation, escalationHintMarker, sandboxDenialMarker, validateEscalationArgs, type SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { CodeReadConfig, VersionedEditConfig } from '../config.js'
import { assertInput, fail, throwIfAborted } from '../errors.js'
import { capUtf8 } from '../render.js'
import { directToolExecution, type ToolExecutionScope } from '../services/tool-generation.js'
import { ownerId, resolveWorkspaceFile, revalidateWorkspaceTarget } from '../services/workspace-authority.js'
import type { ObservationStore } from './observations.js'
import { applyPreparedEdits, changedByteCount, formatOperationDiff, prepareRangeEdits, type RangeEdit } from './range-edits.js'
import { digestBytes, encodeDocumentBody, readStableFile } from './text-document.js'

export interface EditDiagnostics {
  available: boolean
  complete: boolean
  reason?: string
  total: number
  retained?: number
  errors: number
  warnings: number
  fresh: boolean
}

export type DiagnosticsAfterWrite = (input: {
  file: string
  text: string
  exec: Parameters<typeof ownerId>[0]
}) => Promise<EditDiagnostics | undefined>

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key))
  assertInput(unknown.length === 0, `unknown edit_ranges argument(s): ${unknown.join(', ')}`)
}

function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return { text: value, truncated: false }
  return { text: capUtf8(value, maxBytes), truncated: true }
}

interface EditResult {
  file: string
  applied: boolean
  landedExact: boolean
  postWriteWarning?: string
  oldVersion: string
  intendedVersion: string
  newVersion?: string
  changedLines: number
  changedBytes: number
  diffPreview: string
  diffTruncated: boolean
  diffBytes: number
  diffDigest: string
  diffLocator?: string
  diffRetrievalHint?: string
  diagnostics?: EditDiagnostics
  resultBytes: number
  resultTruncated: boolean
  limitReasons: string[]
}

function renderEditResult(value: EditResult): string {
  const lines = [
    value.file + ': applied=' + value.applied + ', landedExact=' + value.landedExact + '; ' + value.oldVersion + ' -> ' + (value.newVersion ?? 'unverified') + ' (intended ' + value.intendedVersion + '); ' + value.changedLines + ' changed lines, ' + value.changedBytes + ' changed bytes',
    ...(value.postWriteWarning === undefined ? [] : ['post-write warning: ' + value.postWriteWarning]),
    value.diffPreview,
    ...(value.diffLocator === undefined ? [] : ['full diff: ' + value.diffLocator + ' (' + (value.diffRetrievalHint ?? 'use the locator') + ')']),
    ...(value.diagnostics === undefined ? [] : ['diagnostics: available=' + value.diagnostics.available + ', ' + value.diagnostics.errors + ' errors, ' + value.diagnostics.warnings + ' warnings (fresh=' + value.diagnostics.fresh + ')' + (value.diagnostics.reason === undefined ? '' : '; ' + value.diagnostics.reason)]),
    ...(value.resultTruncated ? ['result limited: ' + value.limitReasons.join(', ')] : []),
  ]
  return lines.join('\n')
}

function editResultBytes(value: EditResult): number {
  return Math.max(Buffer.byteLength(JSON.stringify(value), 'utf8'), Buffer.byteLength(renderEditResult(value), 'utf8'))
}

export async function resolveMutationPolicy(
  ctx: Context,
  exec: Parameters<typeof ownerId>[0],
  input: { sandboxPermissions?: string; justification?: string; approvalReason: string; approvalRequired?: boolean },
): Promise<SandboxExecutionPolicy> {
  validateEscalationArgs(input.sandboxPermissions, input.justification)
  if (ctx.fs.sandboxMode === undefined && input.sandboxPermissions !== undefined) {
    fail('edit_ranges cannot escalate because the mounted filesystem does not enforce sandbox policy', 'CODING_UNSUPPORTED')
  }
  const agent = exec.agent
  if (agent === undefined) fail('edit_ranges requires a live agent for mutation policy', 'CODING_UNSUPPORTED')
  const effective = ctx.sandboxPolicy.resolve({ session: agent.session })
  let mode = effective.mode
  if (input.sandboxPermissions !== undefined && input.justification !== undefined) {
    mode = await approveEscalation({
      requestedMode: input.sandboxPermissions,
      justification: input.justification,
      effectiveMode: effective.mode,
      subject: 'operation',
    }, {
      approver: ctx.approval,
      agent,
      callId: exec.callId,
      toolName: 'edit_ranges',
      signal: exec.signal,
    })
  } else {
    if (mode === 'read-only') {
      fail(sandboxDenialMarker(mode) + '\n' + escalationHintMarker('operation'), 'CODING_WORKSPACE_DENIED')
    }
    if (input.approvalRequired !== false) {
      const decision = await ctx.approval.request({
        agent,
        toolName: 'edit_ranges',
        callId: exec.callId,
        reason: input.approvalReason,
        signal: exec.signal,
      })
      if (decision !== 'allowed-once') {
        fail(`edit_ranges approval was not granted (${decision})`, 'CODING_APPROVAL_DENIED')
      }
    }
  }
  if (mode === 'read-only') fail('edit_ranges cannot mutate under read-only policy', 'CODING_WORKSPACE_DENIED')
  return ctx.sandboxPolicy.resolve({ session: agent.session, mode })
}

export function applyEditRangesTool(
  ctx: Context,
  config: VersionedEditConfig,
  readConfig: CodeReadConfig,
  inlineMaxBytes: number,
  observations: ObservationStore,
  diagnosticsAfterWrite?: DiagnosticsAfterWrite,
  approvalRequired = true,
  execution: ToolExecutionScope = directToolExecution,
): () => Promise<void> {
  return ctx.effect(() => ctx.tools.register(defineTool({
    name: 'edit_ranges',
    description: `Apply exact-version, non-overlapping line operations only to source observed by code_read. ${approvalRequired ? 'Requires one-shot approval.' : 'Operator configured writes without approval.'}`,
    parameters: {
      file: { type: 'string', required: true, description: 'The same file passed to code_read.' },
      version: { type: 'string', required: true, description: 'Exact-byte version returned by code_read.' },
      ...(ctx.fs.sandboxMode === undefined ? {} : {
        sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: 'One-call sandbox escalation target; requires justification.' },
        justification: { type: 'string', description: 'Required sentence explaining a sandbox escalation.' },
      }),
      edits: {
        type: 'array',
        required: true,
        items: {
          oneOf: [
            {
              type: 'object', additionalProperties: false, properties: {
                kind: { type: 'string', const: 'replace', required: true },
                startLine: { type: 'integer', required: true },
                endLine: { type: 'integer', required: true },
                replacement: { type: 'string', required: true },
              },
            },
            {
              type: 'object', additionalProperties: false, properties: {
                kind: { type: 'string', const: 'insert_before', required: true },
                line: { type: 'integer', required: true },
                text: { type: 'string', required: true },
              },
            },
            {
              type: 'object', additionalProperties: false, properties: {
                kind: { type: 'string', const: 'insert_after', required: true },
                line: { type: 'integer', required: true },
                text: { type: 'string', required: true },
              },
            },
            {
              type: 'object', additionalProperties: false, properties: {
                kind: { type: 'string', const: 'append', required: true },
                text: { type: 'string', required: true },
              },
            },
            {
              type: 'object', additionalProperties: false, properties: {
                kind: { type: 'string', const: 'delete', required: true },
                startLine: { type: 'integer', required: true },
                endLine: { type: 'integer', required: true },
              },
            },
          ],
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file: { type: 'string', required: true },
          applied: { type: 'boolean', required: true },
          landedExact: { type: 'boolean', required: true },
          postWriteWarning: { type: 'string' },
          oldVersion: { type: 'string', required: true },
          intendedVersion: { type: 'string', required: true },
          newVersion: { type: 'string' },
          changedLines: { type: 'integer', required: true },
          changedBytes: { type: 'integer', required: true },
          diffPreview: { type: 'string', required: true },
          diffTruncated: { type: 'boolean', required: true },
          diffBytes: { type: 'integer', required: true },
          diffDigest: { type: 'string', required: true },
          resultBytes: { type: 'integer', required: true },
          resultTruncated: { type: 'boolean', required: true },
          limitReasons: { type: 'array', required: true, items: { type: 'string' } },
          diffLocator: { type: 'string' },
          diffRetrievalHint: { type: 'string' },
          diagnostics: {
            type: 'object',
            additionalProperties: false,
            properties: {
              available: { type: 'boolean', required: true },
              complete: { type: 'boolean', required: true },
              reason: { type: 'string' },
              total: { type: 'integer', required: true },
              retained: { type: 'integer' },
              errors: { type: 'integer', required: true },
              warnings: { type: 'integer', required: true },
              fresh: { type: 'boolean', required: true },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: renderEditResult(value as EditResult),
      }],
    },
    execute(args, exec) {
      return execution.run(exec, async exec => {
      assertKnownKeys(args as Record<string, unknown>, [
        'file', 'version', 'edits', ...(ctx.fs.sandboxMode === undefined ? [] : ['sandbox_permissions', 'justification']),
      ])
      assertInput(args.file.length > 0, 'file must be non-empty')
      assertInput(args.version.length >= 22, 'version must be an exact code_read token')
      assertInput(args.edits.length >= 1 && args.edits.length <= config.maxOperations, `edits must contain 1-${config.maxOperations} operations`)
      const resolved = await resolveWorkspaceFile(ctx, exec, args.file)
      const stable = await readStableFile(ctx, exec, resolved.target, readConfig.maxFileBytes, resolved.info)
      if (stable.version !== args.version) {
        fail(`stale file version (current ${stable.version}); reread the file`, 'CODING_STALE_VERSION')
      }
      const prepared = prepareRangeEdits(stable.document, args.edits as RangeEdit[])
      const observedRanges = prepared.flatMap(edit => edit.observedRange === undefined ? [] : [edit.observedRange])
      const owner = ownerId(exec)
      const observation = observations.require(owner, stable.target, args.version, observedRanges, config.requireObservedRanges)
      if (String(observation.providerVersion) !== String(stable.info.version)) {
        fail('provider file version no longer matches the observed version; reread the file', 'CODING_STALE_VERSION')
      }
      const changedBytes = changedByteCount(stable.document.body, prepared)
      if (changedBytes > config.maxChangedBytes) {
        fail(`edit changes ${changedBytes} bytes, above the ${config.maxChangedBytes}-byte limit`, 'CODING_LIMIT_EXCEEDED')
      }
      const newBody = applyPreparedEdits(stable.document.body, prepared)
      const intendedBytes = encodeDocumentBody(stable.document, newBody)
      if (Buffer.from(intendedBytes).equals(Buffer.from(stable.bytes))) fail('edit operations produce no byte changes', 'CODING_INVALID_INPUT')
      if (intendedBytes.byteLength > readConfig.maxFileBytes) {
        fail(`resulting file exceeds the ${readConfig.maxFileBytes}-byte exact-version limit`, 'CODING_LIMIT_EXCEEDED')
      }
      const fullDiff = formatOperationDiff(stable.document, prepared)
      let previewBudget = Math.max(256, Math.floor(inlineMaxBytes / 2))
      let preview = truncateUtf8(fullDiff, previewBudget)
      const intendedVersion = digestBytes(intendedBytes)
      const diffDigest = digestBytes(Buffer.from(fullDiff, 'utf8'))
      let minimumEvidence: EditResult = {
        file: resolved.displayPath, applied: true, landedExact: false, postWriteWarning: 'x'.repeat(128),
        oldVersion: args.version, intendedVersion, newVersion: intendedVersion,
        changedLines: prepared.reduce((total, edit) => total + edit.changedLines, 0), changedBytes,
        diffPreview: truncateUtf8(fullDiff, 256).text, diffTruncated: true,
        diffBytes: Buffer.byteLength(fullDiff, 'utf8'), diffDigest,
        resultBytes: 0, resultTruncated: true, limitReasons: ['result_metadata_bytes'],
      }
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const next = editResultBytes(minimumEvidence)
        if (next === minimumEvidence.resultBytes) break
        minimumEvidence = { ...minimumEvidence, resultBytes: next }
      }
      assertInput(minimumEvidence.resultBytes <= inlineMaxBytes, 'configured edit_ranges result byte limit is too small for guaranteed post-commit evidence')
      let spill: { locator: string; retrievalHint: string } | undefined
      let spillUnavailable = false

      const sandboxPolicy = await resolveMutationPolicy(ctx, exec, {
        ...(args.sandbox_permissions === undefined ? {} : { sandboxPermissions: args.sandbox_permissions }),
        ...(args.justification === undefined ? {} : { justification: args.justification }),
        approvalRequired,
        approvalReason: [
          `Modify ${resolved.displayPath} with ${prepared.length} exact-version operation(s).`,
          `Changed-byte budget: ${changedBytes}; resulting bytes: ${intendedBytes.byteLength}.`,
          `Operations: ${prepared.map(edit => edit.summary).join(', ')}.`,
        ].join(' '),
      })
      throwIfAborted(exec.signal)
      if (Buffer.byteLength(fullDiff, 'utf8') > 256 && exec.agent !== undefined) {
        try {
          const saved = await ctx.spillStore.saveText({
            owner: { sessionId: exec.agent.session.id },
            source: { toolName: 'edit_ranges', callId: exec.callId, label: 'diff' },
            suggestedName: 'edit_ranges.diff',
            content: fullDiff,
          })
          spill = { locator: String(saved.locator), retrievalHint: saved.retrievalHint }
        } catch {
          spillUnavailable = true
        }
      }
      const current = await revalidateWorkspaceTarget(ctx, exec, args.file, stable.target)
      const intent = await ctx.waterfall('fs/write-intent', current.target, exec, () => undefined) as FsWriteIntent | undefined
      if (intent?.kind !== 'replaceIfVersion') {
        fail('filesystem observation policy did not authorize an exact-version replacement', 'CODING_NOT_OBSERVED')
      }
      if (String(intent.version) !== String(observation.providerVersion)) {
        fail('filesystem observation policy version differs from code_read; reread the file', 'CODING_STALE_VERSION')
      }
      const newText = Buffer.from(intendedBytes).toString('utf8')
      throwIfAborted(exec.signal)
      const outcome = await ctx.fs.writeText(current.target, newText, intent, exec.signal, sandboxPolicy)
      let landedVersion: string | undefined
      let landedText: string | undefined
      let landedProviderVersion = outcome.version
      let landedExact = false
      let postWriteWarning: string | undefined
      const warn = (message: string) => {
        const combined = postWriteWarning === undefined ? message : postWriteWarning + '; ' + message
        postWriteWarning = capUtf8(combined, 1_024)
      }
      try {
        const landed = await readStableFile(ctx, exec, current.target, readConfig.maxFileBytes, {
          type: 'file',
          version: outcome.version,
          size: intendedBytes.byteLength,
        })
        landedVersion = digestBytes(landed.bytes)
        landedText = landed.document.text
        landedProviderVersion = landed.info.version
        landedExact = Buffer.from(landed.bytes).equals(Buffer.from(intendedBytes))
        if (!landedExact) warn('the provider committed the write, but the immediate landed bytes differ from the approved preview')
      } catch (error) {
        landedExact = false
        warn(`the provider committed the write, but landed-byte verification failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        ctx.emit('fs/observed', current.target, { kind: 'present', version: landedProviderVersion }, exec)
      } catch (error) {
        warn(`observation publication failed after commit: ${error instanceof Error ? error.message : String(error)}`)
      }
      observations.invalidateTarget(owner, current.target)

      let diagnostics: EditDiagnostics | undefined
      if (config.diagnosticsOnWrite && diagnosticsAfterWrite !== undefined) {
        if (!landedExact || landedText === undefined) {
          diagnostics = { available: false, complete: false, reason: 'landed content was not verified', total: 0, errors: 0, warnings: 0, fresh: false }
        } else {
          try {
            diagnostics = await diagnosticsAfterWrite({ file: resolved.displayPath, text: landedText, exec })
              ?? { available: false, complete: false, reason: 'no matching active language server', total: 0, errors: 0, warnings: 0, fresh: false }
          } catch (error) {
            diagnostics = { available: false, complete: false, reason: error instanceof Error ? error.message : String(error), total: 0, errors: 0, warnings: 0, fresh: false }
          }
        }
      }
      if (diagnostics?.reason !== undefined) diagnostics = { ...diagnostics, reason: capUtf8(diagnostics.reason, 512) }
      let availableSpill = spill
      const limitReasons: string[] = []
      if (availableSpill !== undefined && Buffer.byteLength(availableSpill.locator, 'utf8') > 1_024) {
        availableSpill = undefined
        spillUnavailable = true
      } else if (availableSpill !== undefined) {
        availableSpill = { locator: availableSpill.locator, retrievalHint: capUtf8(availableSpill.retrievalHint, 512) }
      }
      let effectiveSpill = preview.truncated ? availableSpill : undefined
      if (preview.truncated) limitReasons.push('diff_preview_bytes')
      if (preview.truncated && spillUnavailable) limitReasons.push('diff_spill_unavailable')
      const buildResult = (): EditResult => {
        const reasons = [...new Set(limitReasons)].sort()
        let result: EditResult = {
          file: resolved.displayPath, applied: true, landedExact,
          ...(postWriteWarning === undefined ? {} : { postWriteWarning }),
          oldVersion: args.version, intendedVersion, ...(landedVersion === undefined ? {} : { newVersion: landedVersion }),
          changedLines: prepared.reduce((total, edit) => total + edit.changedLines, 0), changedBytes,
          diffPreview: preview.text, diffTruncated: preview.truncated, diffBytes: Buffer.byteLength(fullDiff, 'utf8'), diffDigest,
          ...(effectiveSpill === undefined ? {} : { diffLocator: effectiveSpill.locator, diffRetrievalHint: effectiveSpill.retrievalHint }),
          ...(diagnostics === undefined ? {} : { diagnostics }),
          resultBytes: 0, resultTruncated: reasons.length > 0, limitReasons: reasons,
        }
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const next = editResultBytes(result)
          if (next === result.resultBytes) break
          result = { ...result, resultBytes: next }
        }
        return result
      }
      let result = buildResult()
      while (result.resultBytes > inlineMaxBytes && previewBudget > 256) {
        previewBudget = Math.max(256, previewBudget - Math.max(1, result.resultBytes - inlineMaxBytes))
        preview = truncateUtf8(fullDiff, previewBudget)
        if (preview.truncated && effectiveSpill === undefined) effectiveSpill = availableSpill
        if (preview.truncated && spillUnavailable && !limitReasons.includes('diff_spill_unavailable')) limitReasons.push('diff_spill_unavailable')
        if (!limitReasons.includes('result_page_bytes')) limitReasons.push('result_page_bytes')
        result = buildResult()
      }
      if (result.resultBytes > inlineMaxBytes && effectiveSpill?.retrievalHint !== undefined) {
        effectiveSpill = { locator: effectiveSpill.locator, retrievalHint: '' }
        if (!limitReasons.includes('diff_retrieval_hint_bytes')) limitReasons.push('diff_retrieval_hint_bytes')
        result = buildResult()
      }
      if (result.resultBytes > inlineMaxBytes && effectiveSpill !== undefined) {
        effectiveSpill = undefined
        if (!limitReasons.includes('diff_spill_metadata_bytes')) limitReasons.push('diff_spill_metadata_bytes')
        result = buildResult()
      }
      if (result.resultBytes > inlineMaxBytes && diagnostics?.reason !== undefined) {
        diagnostics = { ...diagnostics, reason: capUtf8(diagnostics.reason, 64) }
        if (!limitReasons.includes('diagnostic_reason_bytes')) limitReasons.push('diagnostic_reason_bytes')
        result = buildResult()
      }
      if (result.resultBytes > inlineMaxBytes && diagnostics !== undefined) {
        diagnostics = undefined
        if (!limitReasons.includes('diagnostic_metadata_bytes')) limitReasons.push('diagnostic_metadata_bytes')
        result = buildResult()
      }
      if (result.resultBytes > inlineMaxBytes && postWriteWarning !== undefined) {
        postWriteWarning = capUtf8(postWriteWarning, 128)
        if (!limitReasons.includes('warning_bytes')) limitReasons.push('warning_bytes')
        result = buildResult()
      }
      if (result.resultBytes > inlineMaxBytes) {
        previewBudget = 256
        preview = truncateUtf8(fullDiff, previewBudget)
        effectiveSpill = undefined
        diagnostics = undefined
        postWriteWarning = postWriteWarning === undefined ? undefined : capUtf8(postWriteWarning, 128)
        limitReasons.splice(0, limitReasons.length, 'result_metadata_bytes')
        result = buildResult()
      }
      return result
      }, { preserveResultAfterAbort: true })
    },
  })), 'dsh-coding-tools.tool.edit-ranges')
}
