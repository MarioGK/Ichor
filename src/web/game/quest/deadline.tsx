/** Owner-only local quest deadline display and responsive Sheet editor. */
import { useCallback, useEffect, useRef, useState } from "react"
import { deadlineInput, formatDeadline, resolveDeadline } from "../../../quest-deadline.ts"
import { isOwner } from "../../../rights.ts"
import type { Quest, User } from "../../../types.ts"
import { validZone } from "../../../when.ts"
import { Icon } from "../../icons.tsx"
import { useKeptText } from "../../kept-text.ts"
import { over } from "../../ui.tsx"
import { Button, Field, Glyph, Sheet, Tag } from "../kit.tsx"
import { useQuestDeadlineSave, type QuestDeadlineValue } from "./deadline-save.ts"

export type QuestDeadlineAlert = {
  rev: number
  episode: number
  late: boolean
  forecastAt?: number
  dependencyN?: number
  warnedAt?: number
}

type QuestWithDeadline = Quest & {
  deadline?: QuestDeadlineValue | null
  deadlineRev?: number
  deadlineAlert?: QuestDeadlineAlert
}

const MIN_CLOCK = Date.parse("0001-01-01T00:00Z")
const MAX_CLOCK = Date.UTC(10000, 0)

function isValidForecastAt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= MIN_CLOCK && value < MAX_CLOCK
}

export function visibleDeadlineMiss(
  q: QuestWithDeadline,
  { canSee, locked, readOnly }: { canSee: boolean; locked?: boolean; readOnly?: boolean },
): {
  rev: number
  episode?: number
  forecastAt: number
  formattedForecast: string
  dependencyN?: number
} | undefined {
  if (!canSee || locked || readOnly || over(q)) return undefined
  const saved = q.deadline ?? undefined
  const savedRev = q.deadlineRev ?? 0
  if (!saved || typeof saved.zone !== "string" || !validZone(saved.zone)) return undefined
  const alert = q.deadlineAlert
  if (!alert || typeof alert !== "object") return undefined
  if (typeof alert.rev !== "number" || !Number.isFinite(alert.rev) || alert.rev !== savedRev) return undefined
  if (alert.late !== true) return undefined
  if (!isValidForecastAt(alert.forecastAt)) return undefined
  let formattedForecast: string
  try {
    formattedForecast = formatDeadline({ at: alert.forecastAt, zone: saved.zone })
  } catch {
    return undefined
  }
  const dependencyN =
    typeof alert.dependencyN === "number" && Number.isInteger(alert.dependencyN) && alert.dependencyN > 0
      ? alert.dependencyN
      : undefined
  const episode = typeof alert.episode === "number" && Number.isFinite(alert.episode) ? alert.episode : undefined
  return {
    rev: alert.rev,
    episode,
    forecastAt: alert.forecastAt,
    formattedForecast,
    dependencyN,
  }
}

type DraftMeta = {
  rev: number
  zone: string
  refNow: number
}

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

function metaKey(questId: string, reader?: string): string | undefined {
  if (!reader) return undefined
  return reader === "owner" ? `deadline-meta ${questId}` : `deadline-meta ${JSON.stringify([reader, questId])}`
}

function readMeta(questId: string, reader?: string): DraftMeta | undefined {
  const key = metaKey(questId, reader)
  if (!key) return undefined
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as Partial<DraftMeta>
    if (
      typeof parsed.rev === "number" && Number.isFinite(parsed.rev) &&
      typeof parsed.zone === "string" && parsed.zone.trim() &&
      typeof parsed.refNow === "number" && Number.isFinite(parsed.refNow)
    ) {
      return { rev: parsed.rev, zone: parsed.zone, refNow: parsed.refNow }
    }
  } catch {}
  return undefined
}

function writeMeta(questId: string, meta: DraftMeta | undefined, reader?: string) {
  const key = metaKey(questId, reader)
  if (!key) return
  try {
    if (meta) localStorage.setItem(key, JSON.stringify(meta))
    else localStorage.removeItem(key)
  } catch {}
}

export function QuestDeadline({
  q,
  me,
  guest,
  locked,
  readOnly,
  legacyAt,
  connected = true,
  now,
}: {
  q: QuestWithDeadline
  me?: User
  guest?: boolean
  locked?: boolean
  readOnly?: boolean
  legacyAt?: number | null
  connected?: boolean
  now?: number
}) {
  const canSee = !guest && q.may === undefined && isOwner(me)
  const saved = q.deadline ?? (q.deadlineRev === undefined && legacyAt ? { at: legacyAt, zone: browserZone() } : undefined)
  const savedRev = q.deadlineRev ?? 0
  const canEdit = canSee && !locked && !readOnly && !over(q)

  const reader = canSee ? me?.id : undefined
  const draftField = `quest ${q.id} deadline`
  const [draft, setDraft] = useKeptText(draftField, { reader, role: me?.role })
  const [prefill, setPrefill] = useState("")
  const [open, setOpen] = useState(false)
  const [meta, setMeta] = useState<DraftMeta | undefined>(() => (draft.trim() ? readMeta(q.id, reader) : undefined))
  const inputRef = useRef<HTMLInputElement | null>(null)
  const scopeKey = `${reader ?? ""}\0${q.id}`
  const [prevScope, setPrevScope] = useState(scopeKey)
  const scopeRef = useRef(scopeKey)
  scopeRef.current = scopeKey
  if (prevScope !== scopeKey) {
    setPrevScope(scopeKey)
    if (open) setOpen(false)
    if (prefill) setPrefill("")
    setMeta(draft.trim() ? readMeta(q.id, reader) : undefined)
  }

  const onConfirmed = useCallback(() => {
    if (scopeRef.current !== scopeKey) return
    setDraft("")
    writeMeta(q.id, undefined, reader)
    setMeta(undefined)
    setOpen(false)
  }, [q.id, reader, scopeKey, setDraft])

  const saver = useQuestDeadlineSave(q.id, saved, savedRev, connected, onConfirmed)

  useEffect(() => {
    if (!open) return
    const raf = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(raf)
  }, [open])

  if (!canSee) return null
  if (!canEdit && !saved) return null

  const formattedSaved = saved ? formatDeadline(saved) : undefined
  const missWarning = visibleDeadlineMiss(q, { canSee, locked, readOnly })
  const activeZone = meta?.zone ?? saved?.zone ?? browserZone()
  const activeRefNow = meta?.refNow ?? now ?? Date.now()
  const openedRev = meta?.rev ?? savedRev
  const revChanged = open && meta !== undefined && savedRev !== meta.rev
  const hasConflict = saver.conflict || revChanged

  const trimmed = open ? (draft || prefill).trim() : ""
  const resolution = trimmed ? resolveDeadline(trimmed, activeZone, activeRefNow) : undefined
  const invalidMessage = typeof resolution === "string" ? resolution : undefined
  const preview = resolution && typeof resolution !== "string" ? resolution : undefined
  const formattedPreview = preview ? formatDeadline(preview) : undefined

  const openEditor = () => {
    const existingMeta = draft.trim() ? readMeta(q.id, reader) : undefined
    const nextMeta: DraftMeta = existingMeta ?? {
      rev: savedRev,
      zone: saved ? saved.zone : browserZone(),
      refNow: now ?? Date.now(),
    }
    // Offer the saved wall time without writing an untouched edit into the draft.
    setPrefill(!draft && saved ? deadlineInput(saved) : "")
    writeMeta(q.id, nextMeta, reader)
    setMeta(nextMeta)
    saver.clearError()
    setOpen(true)
  }

  const closeEditor = () => {
    setOpen(false)
  }

  const handleReviewLatest = () => {
    const refreshed: DraftMeta = {
      rev: savedRev,
      zone: saved ? saved.zone : browserZone(),
      refNow: now ?? Date.now(),
    }
    writeMeta(q.id, refreshed, reader)
    setMeta(refreshed)
    saver.clearError()
  }

  const handleInputChange = (value: string) => {
    setPrefill("")
    setDraft(value)
    if (!meta) {
      const nextMeta: DraftMeta = {
        rev: savedRev,
        zone: saved ? saved.zone : browserZone(),
        refNow: now ?? Date.now(),
      }
      writeMeta(q.id, nextMeta, reader)
      setMeta(nextMeta)
    }
    if (saver.error && !saver.conflict) saver.clearError()
  }

  const handleSave = () => {
    if (!preview || saver.pending || hasConflict) return
    saver.save(openedRev, { at: preview.at, zone: preview.zone })
  }

  const handleClear = () => {
    if (!saved || saver.pending || hasConflict) return
    saver.clear(openedRev)
  }

  return (
    <div
      className="gq-deadline"
      role="group"
      aria-label={formattedSaved ? `Deadline: ${formattedSaved}` : "Deadline: not set"}
      data-deadline={saved ? String(saved.at) : undefined}
      data-deadline-zone={saved?.zone}
      data-deadline-rev={savedRev}
      data-readonly={!canEdit || undefined}
    >
      <div className="gq-deadline-summary">
        <Glyph name="clock" size={14} className="gq-deadline-icon" />
        <span className="gq-deadline-label">Deadline</span>
        {formattedSaved ? (
          <Tag tone="calm" size="sm" shape="none" className="gq-deadline-value">
            {formattedSaved}
          </Tag>
        ) : (
          <span className="gq-deadline-empty">Not set</span>
        )}
      </div>

      {canEdit && (
        <Button
          kind="quiet"
          size="sm"
          className="gq-deadline-trigger"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={formattedSaved ? "Edit deadline" : "Set deadline"}
          onClick={openEditor}
        >
          {formattedSaved ? "Edit deadline" : "Set deadline"}
        </Button>
      )}

      {missWarning && (
        <div
          className="gq-deadline-miss"
          data-deadline-miss=""
          data-deadline-alert-rev={missWarning.rev}
          data-deadline-alert-episode={missWarning.episode}
          data-deadline-alert-dep={missWarning.dependencyN}
        >
          <Icon name="alert" size={14} className="gq-deadline-miss-icon" />
          <span className="gq-deadline-miss-text">
            <strong className="gq-deadline-miss-label">Past deadline:</strong>{" "}
            forecast {missWarning.formattedForecast}
            {missWarning.dependencyN !== undefined ? ` (delayed by quest #${missWarning.dependencyN})` : null}
          </span>
        </div>
      )}

      {canEdit && (
        <Sheet
          open={open}
          onClose={closeEditor}
          title={saved ? "Edit deadline" : "Set deadline"}
          subtitle={`Time zone: ${activeZone}`}
          tone={hasConflict ? "you" : "calm"}
          footer={
            <div className="gq-deadline-foot">
              <Button
                kind="main"
                size="md"
                loading={saver.pending && saver.pendingAction === "save"}
                disabled={!preview || saver.pending || hasConflict}
                onClick={handleSave}
              >
                Save deadline
              </Button>
              {saved && (
                <Button
                  kind="danger"
                  size="md"
                  asksFirst
                  confirmLabel="Confirm clear"
                  loading={saver.pending && saver.pendingAction === "clear"}
                  disabled={saver.pending || hasConflict}
                  onClick={handleClear}
                >
                  Clear deadline
                </Button>
              )}
              <Button kind="quiet" size="md" disabled={saver.pending} onClick={closeEditor}>
                Cancel
              </Button>
            </div>
          }
        >
          <form
            className="gq-deadline-form"
            onSubmit={e => {
              e.preventDefault()
              handleSave()
            }}
          >
            {formattedSaved && (
              <div className="gq-deadline-current" data-deadline-current="">
                <span className="gq-deadline-meta-label">Current deadline</span>
                <span className="gq-deadline-meta-val">{formattedSaved}</span>
              </div>
            )}

            {hasConflict && (
              <div className="gq-deadline-alert" role="alert" data-deadline-conflict="">
                <p className="gq-deadline-alert-text">
                  {saver.error || "This deadline changed elsewhere. Review the latest saved value before saving again."}
                </p>
                <p className="gq-deadline-alert-meta">
                  Latest saved: {formattedSaved ?? "No deadline"}
                </p>
                <Button
                  kind="you"
                  size="sm"
                  disabled={saver.pending}
                  onClick={handleReviewLatest}
                >
                  Review latest
                </Button>
              </div>
            )}

            {!hasConflict && saver.error && (
              <div className="gq-deadline-alert" role="alert" data-deadline-error="">
                <p className="gq-deadline-alert-text">{saver.error}</p>
              </div>
            )}

            <Field
              label="Deadline"
              hint={`Try "Friday by 4 pm" or an explicit date and time (using ${activeZone}).`}
              error={invalidMessage}
              className="gq-deadline-field"
            >
              <input
                ref={inputRef}
                type="text"
                className="gq-deadline-input"
                name="deadline"
                value={draft || prefill}
                onChange={e => handleInputChange(e.target.value)}
                placeholder="Friday by 4 pm or 2026-12-30 16:00"
                autoComplete="off"
                spellCheck={false}
                disabled={saver.pending}
              />
            </Field>

            {preview && formattedPreview && (
              <div className="gq-deadline-preview" role="status" aria-live="polite" data-deadline-preview="">
                <span className="gq-deadline-meta-label">Resolved deadline</span>
                <strong className="gq-deadline-preview-val">{formattedPreview}</strong>
                <span className="gq-deadline-preview-zone">{preview.zone}</span>
              </div>
            )}

            {!connected && (
              <p className="gq-deadline-offline" role="status">
                Offline. Your draft is kept on this device until you reconnect.
              </p>
            )}
          </form>
        </Sheet>
      )}
    </div>
  )
}
