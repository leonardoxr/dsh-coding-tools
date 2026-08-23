# Changelog

## 0.1.0 - Unreleased

- Add exact-byte `code_read` with owner-scoped observed line intervals.
- Add approval-gated atomic `edit_ranges` with provider version checks and bounded diff spill.
- Add pinned, bounded, read-only `ast_grep` over one immutable provider-read stdin snapshot with owner/query-bound pagination; broad scans remain gated pending atomic read confinement.
- Add persistent read-only `lsp` queries, bounded JSON-RPC, fresh diagnostics, idle shutdown, and server mutation rejection.
- Add adversarial tests, security documentation, a host-only package bundle, and profile patch.
