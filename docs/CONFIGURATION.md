# Configuration Reference

The exported Schemastery `Config` validates profile configuration and fills defaults. The Host registers that schema under the `coding-tools` settings namespace, with the profile row as its base layer and persistent user settings above it. The browser half contributes an explicit **Coding tools** card to **Settings → Plugins → Plugin configuration** for four tool-availability switches and two approval-policy switches; advanced limits and language-server plans remain profile configuration. Changes apply live through a serialized generation replacement: tool registrations, approval policy, cursors, observations, and process-backed resources are replaced as one lifecycle unit. In-flight reads and queries are cancelled, edits that may already have committed are drained to an explicit result, and existing cursors and `code_read` version tokens are invalidated. If a committed configuration cannot activate, the runtime stays fail-closed with these tools guarded off until a later valid commit succeeds; Settings watcher failures are contained and logged by the Host. Unknown or invalid values are rejected; `versionedEdit.enabled` cannot be true when `codeRead.enabled` is false. Patch layers replace matching Cordis row configuration rather than deep-merging it, so include the full intended base configuration in the final matching row.

## Global

| Key | Default | Purpose |
|---|---:|---|
| `inlineMaxBytes` | 8192 | Model-facing native-render budget. |
| `cursorTtlMs` | 300000 | Server-stored cursor idle lifetime. |
| `maxCursors` | 256 | Global per-subsystem cursor entry cap. |

## `approvals`

| Key | Default | Purpose |
|---|---:|---|
| `editRanges` | `true` | Require generic one-shot approval before ordinary exact-version writes. Disabling it does not bypass writable sandbox policy or approval for explicit sandbox escalation. |
| `processStart` | `true` | Require generic one-shot approval before ast-grep and language-server process startup. Disabling it does not bypass executable resolution or mandatory full read-only process confinement. |

These are explicit operator trust controls. Keep both enabled for untrusted repositories or shared deployments.

## `codeRead`

Exact versions require reading the complete file, so `maxBytes` is both the whole-file and returned-content safety ceiling. `snapshotMaxBytes` bounds retained conflict context across observations.

## `versionedEdit`

`requireObservedRanges` should remain true. Every edit follows the public `fs/write-intent` observation-policy waterfall and supplies an explicitly writable resolved policy to `ctx.fs.writeText`. Read-only sessions fail before mutation and advertise the standard one-call `sandbox_permissions` + `justification` retry only when `ctx.fs.sandboxMode` confirms enforcement; a bare filesystem cannot escalate. An already-writable session requires generic one-shot mutation approval when `approvals.editRanges` is enabled.

## `ast`

An empty `executable` resolves the exact optional native binary owned by pinned `@ast-grep/cli`. A non-empty override must be an absolute operator-configured path. The tool never reads project configuration to select a binary, rewrite, or executable arguments.

The secure initial mode accepts exactly one non-symlink regular file and requires a language. It reads a stable byte-bounded snapshot through `ctx.fs`, then sends that snapshot to ast-grep over stdin. Directory and multi-file scans fail closed until DSH exposes an atomic read-confinement/open-handle seam.

## `lsp`

`servers` is a dictionary keyed by a profile name. Each entry requires:

- `command`: absolute executable path
- `args`: fixed operator-configured arguments
- `extensions`: dot-prefixed selectors; an empty list is a wildcard
- `languageId`: LSP document language ID
- `env`: explicit environment overrides
- optional `initializationOptions`

If multiple profiles match one extension, calls must name `profile` explicitly. Workspace symbol calls without a file also require it.

Protocol/lifecycle caps include initialization and request timeouts, idle timeout, frame bytes, pending requests, event queue, retained projects, normalized result items, open-document count, aggregate retained document bytes, diagnostic items, and aggregate diagnostic bytes. Old documents are closed deterministically before eviction.

## `debug`

`debug.enabled` must remain false. Enabling it fails startup because DAP is intentionally unavailable until the later security phase is implemented and tested.
