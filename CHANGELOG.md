# Changelog

## 0.1.6 - 2026-08-24

- Add an explicit, default-off native-Windows compatibility policy for DSH-reported partial restricted-token confinement of `ast_grep` and configured LSP servers.
- Surface persistent and per-launch warnings for Everyone ACL, NTFS hard-link, FAT-class volume, read, network, and process-visibility limitations.
- Order multi-field live settings saves so approval tightening precedes protected feature enablement while reduced isolation and approval opt-outs land last.
- Synchronize complete stable files for every file-backed LSP action under an independent document budget; never report diagnostics from a truncated source prefix.
- Deduplicate, deterministically sort, item-cap, and UTF-8-byte-page LSP and ast-grep results with explicit counts and concrete incomplete-coverage causes.
- Separate code_read complete-file, returned-content, and aggregate snapshot budgets; authorize edits only for complete lines present in the canonical bounded result.
- Bound post-commit edit results and diff previews without weakening exact-version atomic writes, and retain safe completed ast-grep records when subprocess collection becomes lossy.

## 0.1.5 - 2026-08-23

- Apply availability and approval Settings live without restarting DSH Web.
- Replace all enabled tools as one guarded generation, unregister disabled definitions immediately, cancel and drain in-flight calls, and terminate AST/LSP resources before activation.
- Invalidate old cursors and code-read observations on every live reconfiguration, and fail closed after activation failure until a later valid commit succeeds.
- Add adversarial coverage for rapid commits, unload races, partial registration failures, and generation cancellation.

## 0.1.4 - 2026-08-23

- Add independent, restart-applied Settings controls for edit and process-start approval prompts; both remain enabled by default.
- Allow trusted operators to run `edit_ranges`, `ast_grep`, and LSP startup without generic approval while preserving sandbox policy, exact-version writes, bounded execution, and mandatory read-only process confinement.
- Add regression coverage proving approval bypass never bypasses the remaining policy seams.

## 0.1.3 - 2026-08-23

- Fence UI drafts to the Settings revision they were staged from.
- Rebuild every dependency-ordered nested write from the latest snapshot, preserving unrelated concurrent changes and aborting on availability drift.

## 0.1.2 - 2026-08-23

- Add the missing browser bundle and `settings.plugin.item` contribution so the Coding tools card is actually visible under Settings → Plugins → Plugin configuration.
- Add staged, revision-fenced availability switches with dependency-safe ordering for code_read, edit_ranges, ast_grep, and lsp.
- Clarify that advanced limits and language-server plans remain profile configuration.

## 0.1.1 - 2026-08-23

- Expose the complete validated plugin configuration in Settings → Plugins → coding-tools.
- Add restart-applied tool availability controls for code_read, edit_ranges, ast_grep, and lsp.
- Validate edit_ranges cannot be enabled while code_read is disabled.

## 0.1.0 - 2026-08-23

- Add exact-byte `code_read` with owner-scoped observed line intervals.
- Add approval-gated atomic `edit_ranges` with provider version checks and bounded diff spill.
- Add pinned, bounded, read-only `ast_grep` over one immutable provider-read stdin snapshot with owner/query-bound pagination; broad scans remain gated pending atomic read confinement.
- Add persistent read-only `lsp` queries, bounded JSON-RPC, fresh diagnostics, idle shutdown, and server mutation rejection.
- Add adversarial tests, security documentation, a host-only package bundle, and profile patch.
