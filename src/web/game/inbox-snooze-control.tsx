import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import type { Need } from "../../needs.ts"
import { snoozeFor, type InboxSnooze } from "../../inbox-snooze.ts"
import { useInboxSnoozeSave } from "./inbox-snooze-save.ts"
import { localSnoozeChoices } from "./inbox-snooze-state.ts"
import { Button, Field, Plate, Tag } from "./kit.tsx"
import css from "./inbox-snooze-control.css" with { type: "text" }

const LOCAL_DT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/
const pad2 = (n: number) => String(n).padStart(2, "0")

/** Format an epoch timestamp as YYYY-MM-DDTHH:mm in the device local time zone. */
export function toLocalDateTimeInput(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** Parse a local YYYY-MM-DDTHH:mm string, rejecting past, invalid and DST-skipped times. */
export function parseLocalDateTime(
  value: string,
  now: number,
): { ok: true; until: number } | { ok: false; error: string } {
  const match = LOCAL_DT.exec(value.trim())
  if (!match) return { ok: false, error: "Choose a valid local date and time." }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const d = new Date(year, month - 1, day, hour, minute, 0, 0)
  // Round-trip equality rejects impossible calendar dates and DST spring-forward gaps.
  if (
    d.getFullYear() !== year
    || d.getMonth() !== month - 1
    || d.getDate() !== day
    || d.getHours() !== hour
    || d.getMinutes() !== minute
  ) {
    return { ok: false, error: "That local time does not exist. Choose another time." }
  }
  const until = d.getTime()
  if (!Number.isFinite(until) || until <= now) {
    return { ok: false, error: "Choose a future local time." }
  }
  return { ok: true, until }
}

/** Localized return date and time for a saved snooze reminder. */
export function formatReturnTime(until: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(until)
}

export type InboxSnoozeControlProps = {
  need: Need
  person: string | undefined
  records: readonly InboxSnooze[] | undefined
  connected: boolean
  now: number
}

export type InboxSnoozeControlViewProps = {
  need: Need
  snooze?: InboxSnooze
  connected: boolean
  now: number
  pending: boolean
  error?: string
  onSave: (need: Need, until: number | null) => void
  initialOpen?: boolean
  initialCustom?: string
  initialValidationError?: string
}

export function InboxSnoozeControl({ need, person, records, connected, now }: InboxSnoozeControlProps) {
  const { pending, error, save } = useInboxSnoozeSave(person, records, connected)
  const snooze = snoozeFor(need, records, now)
  return (
    <InboxSnoozeControlView
      need={need}
      snooze={snooze}
      connected={connected}
      now={now}
      pending={pending}
      error={error}
      onSave={save}
    />
  )
}

export function InboxSnoozeControlView({
  need,
  snooze,
  connected,
  now,
  pending,
  error,
  onSave,
  initialOpen = false,
  initialCustom = "",
  initialValidationError,
}: InboxSnoozeControlViewProps) {
  const [open, setOpen] = useState(initialOpen)
  const [custom, setCustom] = useState(initialCustom)
  const [validationError, setValidationError] = useState<string | undefined>(initialValidationError)
  const triggerWrapRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const lastAttemptRef = useRef<number | null | undefined>(undefined)
  const panelId = useId()
  const wasSnoozedRef = useRef(!!snooze)

  const choices = localSnoozeChoices(now)

  useEffect(() => {
    const isSnoozed = !!snooze
    if (isSnoozed && !wasSnoozedRef.current) {
      setOpen(false)
      setValidationError(undefined)
      lastAttemptRef.current = undefined
    }
    wasSnoozedRef.current = isSnoozed
  }, [snooze])

  function restoreFocus() {
    triggerWrapRef.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true })
  }

  function closePanel() {
    setOpen(false)
    setValidationError(undefined)
    requestAnimationFrame(restoreFocus)
  }

  function submit(until: number | null) {
    if (pending || !connected) return
    if (until !== null && (!Number.isFinite(until) || until <= now)) {
      setValidationError("Choose a future local time.")
      return
    }
    setValidationError(undefined)
    lastAttemptRef.current = until
    onSave(need, until)
  }

  function applyCustom() {
    const parsed = parseLocalDateTime(custom, now)
    if (!parsed.ok) {
      setValidationError(parsed.error)
      return
    }
    submit(parsed.until)
  }

  function retry() {
    if (snooze) {
      submit(null)
      return
    }
    if (lastAttemptRef.current !== undefined) {
      submit(lastAttemptRef.current)
      return
    }
    if (custom.trim()) {
      applyCustom()
      return
    }
    setOpen(true)
    requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled)")?.focus({
        preventScroll: true,
      })
    })
  }

  function onPanelKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      closePanel()
    }
  }

  if (snooze) {
    const until = snooze.trigger.until
    return (
      <div className="ib-snooze ib-snooze-saved" data-snoozed="true" aria-busy={pending || undefined}>
        <style>{css}</style>
        <div className="ib-snooze-bar">
          <div className="ib-snooze-status">
            <Tag tone="wait" size="sm">Unresolved</Tag>
            <span className="ib-snooze-when">
              Returns <time dateTime={new Date(until).toISOString()}>{formatReturnTime(until)}</time>
            </span>
          </div>
          <Button
            type="button"
            kind="quiet"
            size="sm"
            className="ib-snooze-return"
            disabled={!connected || pending}
            aria-busy={pending || undefined}
            onClick={() => submit(null)}
          >
            Return now
          </Button>
        </div>
        {!connected && <span role="status" className="ib-snooze-note">Offline. Reconnect to change reminders.</span>}
        {pending && <span role="status" aria-live="polite" className="ib-snooze-note">Returning…</span>}
        {error && (
          <div role="alert" className="ib-snooze-error">
            <span>{error}</span>
            <Button
              type="button"
              size="sm"
              className="ib-snooze-retry"
              disabled={!connected || pending}
              onClick={retry}
            >
              Try again
            </Button>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="ib-snooze ib-snooze-active" data-snoozed="false" aria-busy={pending || undefined}>
      <style>{css}</style>
      <div className="ib-snooze-bar">
        <div ref={triggerWrapRef} className="ib-snooze-trigger-wrap">
          <Button
            type="button"
            kind="quiet"
            size="sm"
            className="ib-snooze-trigger"
            aria-expanded={open}
            aria-controls={panelId}
            aria-busy={pending || undefined}
            onClick={() => {
              if (open) closePanel()
              else setOpen(true)
            }}
          >
            Snooze
          </Button>
        </div>
        {pending && !open && <span role="status" aria-live="polite" className="ib-snooze-note">Saving…</span>}
      </div>
      {open && (
        <div ref={panelRef} id={panelId} role="group" aria-label="Snooze until" onKeyDown={onPanelKeyDown}>
          <Plate tone="calm" cut="sm" pad="sm" className="ib-snooze-panel">
            <div className="ib-snooze-panel-head">
              <p className="ib-snooze-title">Snooze until</p>
              <Button
                type="button"
                kind="quiet"
                size="sm"
                className="ib-snooze-close"
                onClick={closePanel}
              >
                Close
              </Button>
            </div>
            {choices.length > 0 && (
              <div className="ib-snooze-presets">
                {choices.map(choice => (
                  <Button
                    key={choice.until}
                    type="button"
                    kind="quiet"
                    size="sm"
                    className="ib-snooze-preset"
                    disabled={!connected || pending}
                    aria-busy={pending || undefined}
                    onClick={() => submit(choice.until)}
                  >
                    {choice.label}
                  </Button>
                ))}
              </div>
            )}
            <div className="ib-snooze-custom">
              <Field
                label="Local date and time"
                hint={validationError ? undefined : "Uses your device time zone."}
                error={validationError}
              >
                <input
                  type="datetime-local"
                  className="ib-snooze-input"
                  value={custom}
                  min={toLocalDateTimeInput(now)}
                  disabled={pending}
                  onChange={e => {
                    setCustom(e.currentTarget.value)
                    if (validationError) setValidationError(undefined)
                  }}
                />
              </Field>
              <div className="ib-snooze-actions">
                <Button
                  type="button"
                  kind="main"
                  size="sm"
                  className="ib-snooze-apply"
                  disabled={!connected || pending}
                  onClick={applyCustom}
                >
                  Set time
                </Button>
              </div>
            </div>
            {!connected && <span role="status" className="ib-snooze-note">Offline. Reconnect to change reminders.</span>}
            {pending && <span role="status" aria-live="polite" className="ib-snooze-note">Saving…</span>}
          </Plate>
        </div>
      )}
      {error && (
        <div role="alert" className="ib-snooze-error">
          <span>{error}</span>
          <Button
            type="button"
            size="sm"
            className="ib-snooze-retry"
            disabled={!connected || pending}
            onClick={retry}
          >
            Try again
          </Button>
        </div>
      )}
    </div>
  )
}
