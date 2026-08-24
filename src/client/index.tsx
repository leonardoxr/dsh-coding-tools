import { useCallback, useState, useSyncExternalStore } from 'react'
import type { ClientContext, SettingsScope } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-plugins/client'
import {
  availabilityEquals,
  decodeCodingToolsSettings,
  readAvailability,
  saveAvailability,
  stageAvailability,
  type AvailabilityKey,
  type CodingToolsSettings,
  type ToolAvailability,
} from './availability.js'
import { STYLE_ID, styles } from './styles.js'

export const inject = ['slots', 'settingsScope']

interface CardProps {
  scope: SettingsScope<CodingToolsSettings>
}

interface AvailabilityDraft {
  value: ToolAvailability
  revision: number
}

interface ToggleSpec {
  key: AvailabilityKey
  label: string
  hint: string
}

const TOOL_TOGGLES: ToggleSpec[] = [
  {
    key: 'codeRead',
    label: 'code_read',
    hint: 'Bounded source reads and the version observations used by safe edits.',
  },
  {
    key: 'versionedEdit',
    label: 'edit_ranges',
    hint: 'Exact-version, line-based mutations limited to code_read observations.',
  },
  {
    key: 'astGrep',
    label: 'ast_grep',
    hint: 'Immutable structural search over one explicitly named file.',
  },
  {
    key: 'lsp',
    label: 'lsp',
    hint: 'Read-only language intelligence from operator-configured servers.',
  },
]

export function showWindowsPartialConfinementWarning(activeValue: boolean, draftValue: boolean): boolean {
  return activeValue || draftValue
}

export const WINDOWS_PARTIAL_CONFINEMENT_WARNING = 'Security warning: use only with trusted repositories and operator-configured executables. Processes are still forced through read-only policy, but Everyone-writable ACLs and NTFS hard links can weaken write isolation, and FAT-class targets outside granted roots remain writable; this backend does not isolate reads, network access, or process visibility. Full confinement remains mandatory outside native Windows.'

const WINDOWS_COMPATIBILITY_TOGGLE: ToggleSpec = {
  key: 'partialWindowsConfinement',
  label: 'Allow reduced Windows process isolation',
  hint: 'Native Windows only. Lets ast_grep and configured LSP servers start under DSH partial restricted-token read-only confinement.',
}

const APPROVAL_TOGGLES: ToggleSpec[] = [
  {
    key: 'editApproval',
    label: 'Require edit approval',
    hint: 'Ask once before each edit_ranges mutation. Exact-version and observed-range checks remain active when disabled.',
  },
  {
    key: 'processApproval',
    label: 'Require process-start approval',
    hint: 'Ask before ast_grep or a configured language server starts. Read-only process confinement remains active when disabled.',
  },
]

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function ToggleRow(props: {
  spec: ToggleSpec
  value: boolean
  disabled: boolean
  onChange: () => void
}): JSX.Element {
  const { spec, value, disabled, onChange } = props
  return (
    <div className="dct-row">
      <div className="dct-copy">
        <span className="dct-label">{spec.label}</span>
        <span className="dct-hint">{spec.hint}</span>
      </div>
      <button
        type="button"
        role="switch"
        aria-label={`Toggle ${spec.label}`}
        aria-checked={value}
        className="dct-toggle"
        data-checked={value}
        disabled={disabled}
        onClick={onChange}
      >
        <span className="dct-knob" />
      </button>
    </div>
  )
}

export function CodingToolsSettingsCard({ scope }: CardProps): JSX.Element | null {
  const subscribe = useCallback((listener: () => void) => scope.subscribe(listener), [scope])
  const getSnapshot = useCallback(() => scope.getSnapshot(), [scope])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<AvailabilityDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (snapshot.status === 'unavailable') return null
  const settings = snapshot.value
  const current = settings === undefined ? undefined : readAvailability(settings)
  const visible = draft?.value ?? current
  const partialWarningVisible = showWindowsPartialConfinementWarning(
    current?.partialWindowsConfinement ?? false,
    visible?.partialWindowsConfinement ?? false,
  )
  const dirty = draft !== null
  const disabled = !snapshot.writable || saving || visible === undefined || snapshot.revision === undefined

  const toggle = (key: AvailabilityKey): void => {
    if (visible === undefined || disabled || snapshot.revision === undefined) return
    setError(null)
    const next = stageAvailability(visible, key, !visible[key])
    setDraft(current !== undefined && availabilityEquals(next, current)
      ? null
      : { value: next, revision: draft?.revision ?? snapshot.revision })
  }

  const discard = (): void => {
    setDraft(null)
    setError(null)
  }

  const save = async (): Promise<void> => {
    if (settings === undefined || draft === null || !dirty || saving) return
    setSaving(true)
    setError(null)
    try {
      await saveAvailability(scope, draft.value, draft.revision)
      setDraft(null)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <li className="dct-card" data-open={open}>
      <button
        type="button"
        className="dct-header"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="dct-heading">
          <span className="dct-title">Coding tools</span>
          <span className="dct-description">Choose tool availability and explicit approval behavior.</span>
        </span>
        {dirty ? <span className="dct-pending">Unsaved</span> : null}
        <svg className="dct-chevron" viewBox="0 0 20 20" aria-hidden="true">
          <path d="m5 7.5 5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open ? (
        <div className="dct-body">
          <p className="dct-notice">Saved changes apply live. Reconfiguration cancels reads and queries, drains committed edits, and invalidates cursors and code_read version tokens.</p>
          {visible === undefined ? (
            <p className="dct-status">Loading coding-tools settings…</p>
          ) : (
            <>
              <p className="dct-section">Available tools</p>
              {TOOL_TOGGLES.map((spec) => (
                <ToggleRow
                  key={spec.key}
                  spec={spec}
                  value={visible[spec.key]}
                  disabled={disabled}
                  onChange={() => toggle(spec.key)}
                />
              ))}
              <p className="dct-section dct-section-spaced">Approval prompts</p>
              {APPROVAL_TOGGLES.map((spec) => (
                <ToggleRow
                  key={spec.key}
                  spec={spec}
                  value={visible[spec.key]}
                  disabled={disabled}
                  onChange={() => toggle(spec.key)}
                />
              ))}
              <p className="dct-section dct-section-spaced">Windows compatibility</p>
              <ToggleRow
                spec={WINDOWS_COMPATIBILITY_TOGGLE}
                value={visible.partialWindowsConfinement}
                disabled={disabled}
                onChange={() => toggle('partialWindowsConfinement')}
              />
              {partialWarningVisible ? (
                <p className="dct-warning" role="note">{WINDOWS_PARTIAL_CONFINEMENT_WARNING}</p>
              ) : null}
              <div className="dct-footer">
                {error === null ? null : <p className="dct-error" role="alert">{error}</p>}
                <button type="button" className="dct-button dct-discard" disabled={!dirty || saving} onClick={discard}>
                  Discard
                </button>
                <button type="button" className="dct-button dct-save" disabled={!dirty || saving || !snapshot.writable} onClick={() => { void save() }}>
                  {saving ? 'Saving…' : 'Save'}
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </li>
  )
}

export function apply(ctx: ClientContext): void {
  const scope = ctx.settingsScope.bind<CodingToolsSettings>({
    namespace: 'coding-tools',
    decode: decodeCodingToolsSettings,
  })

  ctx.effect(() => {
    if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) !== null) return () => {}
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-coding-tools'
    tag.dataset.pluginCss = STYLE_ID
    tag.textContent = styles
    document.head.appendChild(tag)
    return () => { tag.remove() }
  }, 'dsh-coding-tools: settings card styles')

  const Card = (): JSX.Element | null => <CodingToolsSettingsCard scope={scope} />
  ctx.slots.inject('settings.plugin.item', () => ctx.slots.register({
    name: 'settings.plugin.item',
    key: 'coding-tools',
  }, Card))
}
