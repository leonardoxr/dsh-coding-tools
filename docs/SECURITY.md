# Security Model

Repository contents, paths, AST patterns, LSP messages, and configured process output are untrusted.

## Invariants

1. Every requested path is resolved by `ctx.fs` and proven contained by the calling session's canonical workspace target.
2. Reads are UTF-8-only, byte-bounded, and exact-byte versioned.
3. Range edits require the same owner, canonical target, exact version, and observed source lines. All operations are validated before one guarded atomic write.
4. Filesystem mutations pass the current per-session sandbox policy to the public filesystem provider.
5. Process-backed tools require one-shot user approval, a fully specified spawn plan, scrubbed environment defaults, read-only DSH confinement, cancellation, time, and output bounds.
6. Protocol frames are size-bounded before body allocation; pending requests and queues are capped.
7. LSP server requests that could mutate or execute commands are rejected. `workspace/applyEdit` always returns `applied: false`.
8. Cursors are random, server-stored, owner-scoped, query-bound, bounded, and expiring.
9. Cordis disposal terminates every owned process and clears all retained cursors and observations.
10. `ast_edit` and DAP debugging remain disabled and unregistered in the initial release.

## Known public-contract gate

DSH currently exposes generic one-shot approval and managed subprocess services, but no atomic process-bound launch authorization. This plugin therefore requests approval immediately before each configured process startup and never starts a process if the request is unavailable, rejected, cancelled, or lacks a live agent.
