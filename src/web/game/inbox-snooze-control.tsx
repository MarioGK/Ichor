import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import type { Need } from "../../needs.ts"
import type { Quest } from "../../types.ts"
import { snoozeFor, type InboxSnooze } from "../../inbox-snooze.ts"
import { useInboxSnoozeSave } from "./inbox-snooze-save.ts"
import { localSnoozeChoices } from "./inbox-snooze-state.ts"
import { Button, Field, Plate, Tag } from "./kit.tsx"
import css from "./inbox-snooze-control.css" with { type: "text" }

const LOCAL_DT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/
const MAX_EPOCH = 8_640_000_000_000_000
const pad2 = (n: number) => String(n).padStart(2, "0")

/** Format an epoch timestamp as YYYY-MM-DDTHH:mm in the device local time zone. */
export function toLocalDateTimeInput(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/**
 * Parse a local YYYY-MM-DDTHH:mm string, rejecting malformed, past, impossible, out-of-range
 * and DST spring-forward gap times. For repeated local times during a DST fall-back,
 * JavaScript resolves to the first (earlier) local occurrence.
 */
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
  if (!Number.isInteger(until) || until <= now || until > MAX_EPOCH) {
    return { ok: false, error: "Choose a future local time." }
  }
  return { ok: true, until }
}

/** Localized return date and time for a saved snooze reminder. */
export function formatReturnTime(until: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(until)
}

export type SnoozeTrigger =
  | { kind: "time"; until: number }
  | { kind: "quest"; questId: string }

export type InboxSnoozeControlProps = {
  need: Need
  person: string | undefined
  records: readonly InboxSnooze[] | undefined
  connected: boolean
  now: number
  targets?: readonly Quest[]
}

export type InboxSnoozeControlViewProps = {
  need: Need
  person?: string
  snooze?: InboxSnooze
  connected: boolean
  now: number
  pending: boolean
  error?: string
  targets?: readonly Quest[]
  onSave: (need: Need, trigger: SnoozeTrigger | null) => void
  getNow?: () => number
  initialOpen?: boolean
  initialCustom?: string
  initialValidationError?: string
}

export function InboxSnoozeControl({ need, person, records, connected, now, targets }: InboxSnoozeControlProps) {
  const { pending, error, save } = useInboxSnoozeSave(person, records, connected)
  const snooze = snoozeFor(need, records, now)
  return (
    <InboxSnoozeControlView
      need={need}
      person={person}
      snooze={snooze}
      connected={connected}
      now={now}
      pending={pending}
      error={error}
      targets={targets}
      onSave={(need, trigger) => save(need, trigger?.kind === "time" ? trigger.until : trigger)}
      getNow={() => Math.max(now, Date.now())}
    />
  )
}

export function InboxSnoozeControlView({
  need,
  person,
  snooze,
  connected,
  now,
  pending,
  error,
  targets,
  onSave,
  getNow,
  initialOpen = false,
  initialCustom = "",
  initialValidationError,
}: InboxSnoozeControlViewProps) {
  const [open, setOpen] = useState(initialOpen)
  const [custom, setCustom] = useState(initialCustom)
  const [validationError, setValidationError] = useState<string | undefined>(initialValidationError)
  const triggerWrapRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const lastAttemptRef = useRef<SnoozeTrigger | null | undefined>(undefined)
  const panelId = useId()
  const wasSnoozedRef = useRef(!!snooze)
  const identity = `${person ?? ""}\0${need.project ?? ""}\0${need.key}\0${need.at}`
  const identityRef = useRef(identity)

  const choices = localSnoozeChoices(now)
  const eligibleTargets = (targets ?? []).filter(q =>
    !!need.project && q.project === need.project && !!q.id,
  )

  useEffect(() => {
    if (identityRef.current === identity) return
    identityRef.current = identity
    setOpen(false)
    setValidationError(undefined)
    lastAttemptRef.current = undefined
  }, [identity])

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

  function currentNow() {
    return getNow ? getNow() : now
  }

  function submit(trigger: SnoozeTrigger | null) {
    if (pending || !connected) return
    if (trigger?.kind === "time" && (!Number.isInteger(trigger.until) || trigger.until <= currentNow() || trigger.until > MAX_EPOCH)) {
      setValidationError("Choose a future local time.")
      return
    }
    if (trigger?.kind === "quest" && !eligibleTargets.some(q => q.id === trigger.questId)) {
      setValidationError("That quest is no longer available to link.")
      return
    }
    setValidationError(undefined)
    lastAttemptRef.current = trigger
    onSave(need, trigger)
  }

  function applyCustom() {
    const parsed = parseLocalDateTime(custom, currentNow())
    if (!parsed.ok) {
      setValidationError(parsed.error)
      return
    }
    submit({ kind: "time", until: parsed.until })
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
    const trigger = snooze.trigger as SnoozeTrigger
    const matchedQuests = trigger.kind === "quest" && need.project
      ? (targets ?? []).filter(q => q.project === need.project && q.id === trigger.questId)
      : []
    const matchedQuest = matchedQuests.length === 1 ? matchedQuests[0] : undefined
    return (
      <div className="ib-snooze ib-snooze-saved" data-snoozed="true" data-snooze-kind={trigger.kind} aria-busy={pending || undefined}>
        <style>{css}</style>
        <div className="ib-snooze-bar">
          <div className="ib-snooze-status">
            <Tag tone="wait" size="sm">Unresolved</Tag>
            {trigger.kind === "time" ? (
              <span className="ib-snooze-when">
                Returns <time dateTime={new Date(trigger.until).toISOString()}>{formatReturnTime(trigger.until)}</time>
              </span>
            ) : matchedQuest ? (
              <span className="ib-snooze-when" data-snooze-target={matchedQuest.id}>
                Returns when <strong className="ib-snooze-target-label">#{matchedQuest.n} {matchedQuest.title}</strong> finishes
              </span>
            ) : (
              <span className="ib-snooze-when">Returns when linked quest finishes</span>
            )}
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
        <span className="ib-snooze-note">Private to you. Blocked work stays unchanged.</span>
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
            <p className="ib-snooze-note">Private reminder for you. Does not answer or change blocked work.</p>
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
                    onClick={() => submit({ kind: "time", until: choice.until })}
                  >
                    {choice.label}
                  </Button>
                ))}
              </div>
            )}
            {eligibleTargets.length > 0 && (
              <div className="ib-snooze-quests" role="group" aria-label="When a linked quest finishes">
                <p className="ib-snooze-section-label">When a linked quest finishes</p>
                <div className="ib-snooze-quest-list">
                  {eligibleTargets.map(q => (
                    <Button
                      key={q.id}
                      type="button"
                      kind="quiet"
                      size="sm"
                      className="ib-snooze-quest"
                      data-snooze-quest={q.id}
                      disabled={!connected || pending}
                      aria-busy={pending || undefined}
                      onClick={() => submit({ kind: "quest", questId: q.id })}
                    >
                      <span className="ib-snooze-quest-num">#{q.n}</span>
                      <span className="ib-snooze-quest-title">{q.title}</span>
                    </Button>
                  ))}
                </div>
              </div>
            )}
            <div className="ib-snooze-custom">
              <Field
                label="Local date and time"
                hint={validationError ? undefined : "Uses your device time zone. Private to you."}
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
