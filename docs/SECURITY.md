# Security Model

Repository contents, paths, AST patterns, LSP messages, and configured process output are untrusted.

## Invariants

1. Every requested path is resolved by `ctx.fs` and proven contained by the calling session's canonical workspace target.
2. Reads are UTF-8-only, byte-bounded, and exact-byte versioned.
3. Range edits require the same owner, canonical target, exact version, and observed source lines. All operations are validated before one guarded atomic write.
4. Filesystem mutations require an explicitly writable per-call sandbox policy. Read-only mode fails before the write and uses DSH's standard one-call escalation contract only with a sandbox-enforcing filesystem; bare providers cannot escalate. Generic approval never widens policy.
5. Process-backed tools require one-shot user approval, a fully specified spawn plan, scrubbed environment defaults, read-only DSH confinement, cancellation, time, and output bounds.
6. Protocol frames are size-bounded before body allocation; pending requests and queues are capped.
7. LSP server requests that could mutate or execute commands are rejected. `workspace/applyEdit` always returns `applied: false`.
8. Cursors are random, server-stored, owner-scoped, query-bound, bounded, and expiring.
9. Cordis disposal aborts in-flight starts, terminates every owned process tree, and clears byte/count/TTL-bounded cursors and observations.
10. Once a guarded write commits, every later failure is contained in an explicit applied/landed warning result; `intendedVersion` remains distinct from optional verified `newVersion`, and diagnostics are suppressed unless landed bytes match. The tool does not throw a retry-inducing post-commit error.
11. Versionless LSP diagnostics are never certified as fresh; versioned diagnostics must pass both version and post-sync sequence barriers.
12. AST search processes receive only one stable provider-read file snapshot over stdin. Broad process-path scans, `ast_edit`, and DAP debugging remain disabled in the initial release.
13. Settings UI writes pass the same strict schema and cross-field validation as profile configuration, and tool availability changes apply only after restart.

## Known public-contract gate

DSH currently exposes generic one-shot approval and managed subprocess services, but no atomic process-bound launch authorization. This plugin therefore requests approval immediately before each configured process startup and never starts a process if the request is unavailable, rejected, cancelled, or lacks a live agent.
