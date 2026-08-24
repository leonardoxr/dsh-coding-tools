import { isAbsolute } from 'node:path'
import Schema from '@deepseek-ai/schemastery'

export interface CodeReadConfig {
  enabled: boolean
  defaultLines: number
  maxLines: number
  maxBytes: number
  maxFileBytes: number
  snapshotMaxBytes: number
}

export interface VersionedEditConfig {
  enabled: boolean
  requireObservedRanges: boolean
  maxOperations: number
  maxChangedBytes: number
  diagnosticsOnWrite: boolean
}

export interface AstConfig {
  grepEnabled: boolean
  executable: string
  maxFileBytes: number
  maxMatchesPerPage: number
  maxTotalMatches: number
  maxParseErrors: number
  maxOutputBytes: number
  timeoutMs: number
}

export interface LspServerConfig {
  command: string
  args: string[]
  extensions: string[]
  languageId: string
  env: Record<string, string>
  initializationOptions?: unknown
}

export interface LspConfig {
  enabled: boolean
  idleTimeoutMs: number
  initializeTimeoutMs: number
  requestTimeoutMs: number
  inlineDiagnosticsWaitMs: number
  maxReferencesPerPage: number
  maxFrameBytes: number
  maxPendingRequests: number
  maxEventQueue: number
  maxProjects: number
  maxItems: number
  maxDiagnostics: number
  maxOpenDocuments: number
  maxDocumentBytes: number
  maxDiagnosticBytes: number
  servers: Record<string, LspServerConfig>
}

export interface ApprovalConfig {
  editRanges: boolean
  processStart: boolean
}

export interface ProcessPolicyConfig {
  allowWindowsPartialReadOnlyProcessConfinement: boolean
}

export interface DebugConfig {
  enabled: boolean
}

export interface Config {
  inlineMaxBytes: number
  cursorTtlMs: number
  maxCursors: number
  approvals: ApprovalConfig
  processPolicy: ProcessPolicyConfig
  codeRead: CodeReadConfig
  versionedEdit: VersionedEditConfig
  ast: AstConfig
  lsp: LspConfig
  debug: DebugConfig
}

const approvalDefaults: ApprovalConfig = {
  editRanges: true,
  processStart: true,
}

const processPolicyDefaults: ProcessPolicyConfig = {
  allowWindowsPartialReadOnlyProcessConfinement: false,
}

const codeReadDefaults: CodeReadConfig = {
  enabled: true,
  defaultLines: 200,
  maxLines: 2_000,
  maxBytes: 262_144,
  maxFileBytes: 16_777_216,
  snapshotMaxBytes: 67_108_864,
}

const versionedEditDefaults: VersionedEditConfig = {
  enabled: true,
  requireObservedRanges: true,
  maxOperations: 100,
  maxChangedBytes: 1_048_576,
  diagnosticsOnWrite: true,
}

const astDefaults: AstConfig = {
  grepEnabled: true,
  executable: '',
  maxFileBytes: 2_097_152,
  maxMatchesPerPage: 50,
  maxTotalMatches: 5_000,
  maxParseErrors: 50,
  maxOutputBytes: 4_194_304,
  timeoutMs: 30_000,
}

const lspDefaults: LspConfig = {
  enabled: true,
  idleTimeoutMs: 300_000,
  initializeTimeoutMs: 20_000,
  requestTimeoutMs: 20_000,
  inlineDiagnosticsWaitMs: 1_200,
  maxReferencesPerPage: 50,
  maxFrameBytes: 4_194_304,
  maxPendingRequests: 64,
  maxEventQueue: 128,
  maxProjects: 16,
  maxItems: 5_000,
  maxDiagnostics: 200,
  maxOpenDocuments: 64,
  maxDocumentBytes: 16_777_216,
  maxDiagnosticBytes: 4_194_304,
  servers: {},
}

const positiveInteger = (value: number): Schema<number> => Schema.number().min(1).max(value).step(1)

const LspServerSchema: Schema<LspServerConfig> = Schema.object({
  command: Schema.string().required(),
  args: Schema.array(Schema.string()).default([]),
  extensions: Schema.array(Schema.string()).default([]),
  languageId: Schema.string().required(),
  env: Schema.dict(Schema.string()).default({}),
  initializationOptions: Schema.any<unknown>(),
})

export const Config: Schema<Config> = Schema.object({
  inlineMaxBytes: Schema.number().min(1_024).max(1_048_576).step(1).default(8_192),
  cursorTtlMs: positiveInteger(3_600_000).default(300_000),
  maxCursors: positiveInteger(10_000).default(256),
  approvals: Schema.object({
    editRanges: Schema.boolean().description('Require one-shot user approval before edit_ranges writes.').default(approvalDefaults.editRanges),
    processStart: Schema.boolean().description('Require one-shot user approval before ast_grep or LSP process startup.').default(approvalDefaults.processStart),
  }).default(approvalDefaults),
  processPolicy: Schema.object({
    allowWindowsPartialReadOnlyProcessConfinement: Schema.boolean()
      .description('Windows only: allow ast_grep and LSP under DSH partial restricted-token read-only confinement. This weakens write isolation and is suitable only for trusted repositories and executables.')
      .default(processPolicyDefaults.allowWindowsPartialReadOnlyProcessConfinement),
  }).default(processPolicyDefaults),
  codeRead: Schema.object({
    enabled: Schema.boolean().description('Expose code_read to agents after restart.').default(codeReadDefaults.enabled),
    defaultLines: positiveInteger(20_000).default(codeReadDefaults.defaultLines),
    maxLines: positiveInteger(20_000).default(codeReadDefaults.maxLines),
    maxBytes: Schema.number().min(1_024).max(67_108_864).step(1).description('Maximum UTF-8 content returned by one code_read call.').default(codeReadDefaults.maxBytes),
    maxFileBytes: positiveInteger(536_870_912).description('Maximum complete file size read for exact hashing, editing, and code_read windows.').default(codeReadDefaults.maxFileBytes),
    snapshotMaxBytes: positiveInteger(536_870_912).description('Aggregate retained exact-snapshot budget for conflict context.').default(codeReadDefaults.snapshotMaxBytes),
  }).default(codeReadDefaults),
  versionedEdit: Schema.object({
    enabled: Schema.boolean().description('Expose edit_ranges to agents after restart; requires code_read.').default(versionedEditDefaults.enabled),
    requireObservedRanges: Schema.boolean().default(versionedEditDefaults.requireObservedRanges),
    maxOperations: positiveInteger(10_000).default(versionedEditDefaults.maxOperations),
    maxChangedBytes: positiveInteger(67_108_864).default(versionedEditDefaults.maxChangedBytes),
    diagnosticsOnWrite: Schema.boolean().default(versionedEditDefaults.diagnosticsOnWrite),
  }).default(versionedEditDefaults),
  ast: Schema.object({
    grepEnabled: Schema.boolean().description('Expose ast_grep to agents after restart.').default(astDefaults.grepEnabled),
    executable: Schema.string().default(astDefaults.executable),
    maxFileBytes: positiveInteger(67_108_864).default(astDefaults.maxFileBytes),
    maxMatchesPerPage: positiveInteger(1_000).default(astDefaults.maxMatchesPerPage),
    maxTotalMatches: positiveInteger(100_000).default(astDefaults.maxTotalMatches),
    maxParseErrors: positiveInteger(1_000).default(astDefaults.maxParseErrors),
    maxOutputBytes: positiveInteger(67_108_864).default(astDefaults.maxOutputBytes),
    timeoutMs: positiveInteger(600_000).default(astDefaults.timeoutMs),
  }).default(astDefaults),
  lsp: Schema.object({
    enabled: Schema.boolean().description('Expose lsp to agents after restart.').default(lspDefaults.enabled),
    idleTimeoutMs: positiveInteger(3_600_000).default(lspDefaults.idleTimeoutMs),
    initializeTimeoutMs: positiveInteger(600_000).default(lspDefaults.initializeTimeoutMs),
    requestTimeoutMs: positiveInteger(600_000).default(lspDefaults.requestTimeoutMs),
    inlineDiagnosticsWaitMs: positiveInteger(60_000).default(lspDefaults.inlineDiagnosticsWaitMs),
    maxReferencesPerPage: positiveInteger(1_000).default(lspDefaults.maxReferencesPerPage),
    maxFrameBytes: positiveInteger(67_108_864).default(lspDefaults.maxFrameBytes),
    maxPendingRequests: positiveInteger(1_024).default(lspDefaults.maxPendingRequests),
    maxEventQueue: positiveInteger(10_000).default(lspDefaults.maxEventQueue),
    maxProjects: positiveInteger(256).default(lspDefaults.maxProjects),
    maxItems: positiveInteger(100_000).default(lspDefaults.maxItems),
    maxDiagnostics: positiveInteger(10_000).default(lspDefaults.maxDiagnostics),
    maxOpenDocuments: positiveInteger(1_024).default(lspDefaults.maxOpenDocuments),
    maxDocumentBytes: positiveInteger(268_435_456).default(lspDefaults.maxDocumentBytes),
    maxDiagnosticBytes: positiveInteger(268_435_456).default(lspDefaults.maxDiagnosticBytes),
    servers: Schema.dict(LspServerSchema).default({}),
  }).default(lspDefaults),
  debug: Schema.object({
    enabled: Schema.boolean().default(false),
  }).default({ enabled: false }),
})

export function assertConfig(config: Config): void {
  if (config.versionedEdit.enabled && !config.codeRead.enabled) {
    throw new Error('dsh-coding-tools: versionedEdit.enabled requires codeRead.enabled')
  }
  if (config.ast.executable !== '' && !isAbsolute(config.ast.executable)) {
    throw new Error('dsh-coding-tools: ast.executable must be an absolute operator-configured path')
  }
  if (config.debug.enabled) {
    throw new Error('dsh-coding-tools: DAP debugging is not available in the secure initial release')
  }
  if (config.codeRead.defaultLines > config.codeRead.maxLines) {
    throw new Error('dsh-coding-tools: codeRead.defaultLines must not exceed codeRead.maxLines')
  }
  if (config.codeRead.maxBytes > config.codeRead.maxFileBytes) {
    throw new Error('dsh-coding-tools: codeRead.maxBytes must not exceed codeRead.maxFileBytes')
  }
  if (config.codeRead.maxFileBytes > config.codeRead.snapshotMaxBytes) {
    throw new Error('dsh-coding-tools: codeRead.maxFileBytes must not exceed codeRead.snapshotMaxBytes')
  }
  if (config.versionedEdit.enabled && config.inlineMaxBytes < 2_048) {
    throw new Error('dsh-coding-tools: inlineMaxBytes must be at least 2048 when edit_ranges is enabled')
  }
  if (config.lsp.enabled && config.inlineMaxBytes < 4_096) {
    throw new Error('dsh-coding-tools: inlineMaxBytes must be at least 4096 when LSP is enabled')
  }
  if (config.ast.grepEnabled && config.inlineMaxBytes < 8_192) {
    throw new Error('dsh-coding-tools: inlineMaxBytes must be at least 8192 when ast_grep is enabled')
  }
  if (config.inlineMaxBytes > config.ast.maxOutputBytes) {
    throw new Error('dsh-coding-tools: inlineMaxBytes must not exceed ast.maxOutputBytes')
  }
  for (const [name, server] of Object.entries(config.lsp.servers)) {
    if (name.trim() === '') throw new Error('dsh-coding-tools: LSP server names must be non-empty')
    if (server.command.trim() === '') throw new Error(`dsh-coding-tools: lsp.servers.${name}.command must be non-empty`)
    if (!isAbsolute(server.command)) throw new Error(`dsh-coding-tools: lsp.servers.${name}.command must be absolute`)
    if (server.languageId.trim() === '') throw new Error(`dsh-coding-tools: lsp.servers.${name}.languageId must be non-empty`)
    if (server.extensions.some(extension => !extension.startsWith('.') || extension.length < 2)) {
      throw new Error(`dsh-coding-tools: lsp.servers.${name}.extensions must contain dot-prefixed extensions`)
    }
    for (const key of Object.keys(server.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
        throw new Error(`dsh-coding-tools: invalid environment name in lsp.servers.${name}.env: ${key}`)
      }
    }
  }
}
