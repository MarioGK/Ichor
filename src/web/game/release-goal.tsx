/**
 * Lazy quest-local Release Goal card and 7-day outcome view.
 * Loaded on demand by src/web/game/quest.tsx so first-page weight stays small.
 * Uses only component-local React state (never shared store or persistent storage).
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react"
import type { GoalView } from "../../release-metrics.ts"
import { injectStyleOnce } from "../style-once.ts"
import { Button, Field, Glyph, Plate, Skeleton, Tag } from "./kit.tsx"
import type { Tone } from "./types.ts"
import css from "./release-goal.css" with { type: "text" }

injectStyleOnce("release-goal", css)

const MAX_TIMEOUT_MS = 2_147_483_647

export type GoalVerdict =
  | "improved"
  | "worse"
  | "missing"
  | "low-sample"
  | "inconclusive"
  | "unavailable"

export type GoalLifecycleState = "waiting" | "scheduled" | "done" | "unavailable"

export type ReleaseGoalOption = {
  id: string
  label: string
}

export type ReleaseGoalResponse = {
  options: ReleaseGoalOption[]
  goal: GoalView | null
  canAttach: boolean
}

export type NormalizedWindow = {
  from: number
  to: number
  value: number | null
  count: number
  unit: string
}

export type NormalizedGoal = {
  metric: string
  label: string
  unit: string
  direction?: "lower" | "higher"
  state: GoalLifecycleState
  dueAt?: number
  evaluatedAt?: number
  minSamples?: number
  baseline: NormalizedWindow | null
  outcome: NormalizedWindow | null
  verdict?: GoalVerdict
  reason?: string
}

export type ReleaseGoalProps = {
  questId: string
  workspaceId?: string
  userId?: string
  role?: string
  sessionKey?: string | number
  canRead: boolean
  questState?: string
  deliveredAt?: number
  connected: boolean
  /** Deterministic timestamp override (tests/fixtures). Omit to use real clock. */
  now?: number
}

export type ReleaseGoalViewState = {
  status: "idle" | "loading" | "ready" | "error" | "denied"
  options: ReleaseGoalOption[]
  goal: NormalizedGoal | null
  canAttach: boolean
  draftMetric: string
  submitting: boolean
  submitError?: string
  loadError?: string
}

export type ReleaseGoalViewProps = {
  state: ReleaseGoalViewState
  connected: boolean
  onSelectMetric: (metric: string) => void
  onAttach: () => void
  onRetry: () => void
}

type KeyedState = ReleaseGoalViewState & { key: string }

const EMPTY_VIEW_STATE: ReleaseGoalViewState = {
  status: "idle",
  options: [],
  goal: null,
  canAttach: false,
  draftMetric: "",
  submitting: false,
}

const EMPTY_KEYED_STATE: KeyedState = {
  ...EMPTY_VIEW_STATE,
  key: "",
}

const UTC_DATE = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
})

const UTC_DAY_MONTH = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
})

/**
 * Single typed adapter for Task 1's `GoalView` from `src/release-metrics.ts`.
 * Assumed `GoalView` shape:
 * {
 *   metric: string
 *   label: string
 *   unit: string
 *   direction?: "lower" | "higher"
 *   state: "waiting" | "scheduled" | "done" | "unavailable"
 *   dueAt?: number
 *   evaluatedAt?: number
 *   minSamples?: number
 *   baseline?: { from: number; to: number; value: number | null; count: number; unit?: string } | null
 *   outcome?: { from: number; to: number; value: number | null; count: number; unit?: string } | null
 *   verdict?: "improved" | "worse" | "missing" | "low-sample" | "inconclusive" | "unavailable"
 *   reason?: string
 * }
 */
export function readGoalView(goal: GoalView): NormalizedGoal {
  const unit = goal.unit
  const readWindow = (
    w: GoalView["baseline"] | GoalView["outcome"],
  ): NormalizedWindow | null => {
    if (!w) return null
    return {
      from: w.from,
      to: w.to,
      value: w.value,
      count: w.count,
      unit: w.unit ?? unit,
    }
  }
  return {
    metric: goal.metric,
    label: goal.label,
    unit,
    direction: goal.direction,
    state: goal.state,
    dueAt: goal.dueAt,
    evaluatedAt: goal.evaluatedAt,
    minSamples: goal.minSamples,
    baseline: readWindow(goal.baseline),
    outcome: readWindow(goal.outcome),
    verdict: goal.verdict,
    reason: goal.reason,
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseResponse(raw: unknown): ReleaseGoalResponse | null {
  if (!isPlainRecord(raw)) return null
  if (!Array.isArray(raw.options) || typeof raw.canAttach !== "boolean") return null
  const options: ReleaseGoalOption[] = []
  for (const item of raw.options) {
    if (!isPlainRecord(item) || typeof item.id !== "string" || typeof item.label !== "string") {
      return null
    }
    const id = item.id.trim()
    const label = item.label.trim()
    if (!id || !label) continue
    options.push({ id, label })
  }
  if (raw.goal !== null && !isPlainRecord(raw.goal)) return null
  return {
    options,
    goal: raw.goal as GoalView | null,
    canAttach: raw.canAttach,
  }
}

export function formatGoalDate(ms: number): string {
  if (!Number.isFinite(ms)) return "Date unavailable"
  return `${UTC_DATE.format(new Date(ms))} UTC`
}

export function formatWindowRange(from: number, to: number): string {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return "Dates unavailable"
  const start = new Date(from)
  const end = new Date(to)
  const sameYear = start.getUTCFullYear() === end.getUTCFullYear()
  const left = sameYear ? UTC_DAY_MONTH.format(start) : UTC_DATE.format(start)
  const right = UTC_DATE.format(end)
  return `${left} – ${right} UTC`
}

export function formatMetricValue(value: number | null, unit: string): string {
  if (value === null || !Number.isFinite(value)) return "No value"
  const num = Number.isInteger(value)
    ? String(value)
    : value.toFixed(Math.abs(value) < 10 ? 2 : 1).replace(/\.?0+$/, "")
  const trimmed = unit.trim()
  if (!trimmed) return num
  if (trimmed === "%") return `${num}%`
  return `${num} ${trimmed}`
}

export function formatSampleCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "Sample count unavailable"
  const n = Math.round(count)
  return n === 1 ? "1 sample" : `${n} samples`
}

export function verdictMeta(verdict: GoalVerdict): {
  label: string
  tone: Tone
  shape: "check" | "repair" | "dot"
  summary: string
} {
  switch (verdict) {
    case "improved":
      return {
        label: "Improved",
        tone: "done",
        shape: "check",
        summary: "Values moved in the better direction after delivery compared with the earlier window. Other changes may also affect this metric.",
      }
    case "worse":
      return {
        label: "Worse",
        tone: "bad",
        shape: "repair",
        summary: "Values moved in the worse direction after delivery compared with the earlier window. Other changes may also affect this metric.",
      }
    case "missing":
      return {
        label: "Missing data",
        tone: "calm",
        shape: "dot",
        summary: "Data was missing for one or both comparison windows, so this check cannot tell which way the metric moved.",
      }
    case "low-sample":
      return {
        label: "Low sample",
        tone: "wait",
        shape: "dot",
        summary: "Too few samples were recorded to read this comparison reliably. Wait for more data before drawing conclusions.",
      }
    case "inconclusive":
      return {
        label: "Inconclusive",
        tone: "calm",
        shape: "dot",
        summary: "The change between the two windows is too small or mixed to call better or worse. Other changes may also affect this metric.",
      }
    case "unavailable":
      return {
        label: "Unavailable",
        tone: "wait",
        shape: "dot",
        summary: "This metric could not be read for the comparison window.",
      }
  }
}

function statusTagForGoal(goal: NormalizedGoal): {
  label: string
  tone: Tone
  shape: "check" | "repair" | "dot"
} {
  if (goal.verdict) {
    const meta = verdictMeta(goal.verdict)
    return { label: meta.label, tone: meta.tone, shape: meta.shape }
  }
  switch (goal.state) {
    case "waiting":
      return { label: "Waiting", tone: "calm", shape: "dot" }
    case "scheduled":
      return { label: "Scheduled", tone: "wait", shape: "dot" }
    case "done":
      return { label: "Checked", tone: "calm", shape: "dot" }
    case "unavailable":
      return { label: "Unavailable", tone: "wait", shape: "dot" }
  }
}

function ReleaseGoalWindow({ title, window }: { title: string; window: NormalizedWindow }) {
  return (
    <div className="rg-window">
      <p className="rg-window-head">{title}</p>
      <p className="rg-window-val">{formatMetricValue(window.value, window.unit)}</p>
      <p className="rg-window-sub">{formatWindowRange(window.from, window.to)}</p>
      <p className="rg-window-sub gk-num">{formatSampleCount(window.count)}</p>
    </div>
  )
}

function buildIdentityKey(props: ReleaseGoalProps): string {
  return [
    props.canRead ? "1" : "0",
    props.workspaceId ?? "",
    props.questId,
    props.userId ?? "",
    props.role ?? "",
    props.sessionKey ?? "",
  ].join(":")
}

function isAccessDeniedStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404
}

export function ReleaseGoalView({
  state,
  connected,
  onSelectMetric,
  onAttach,
  onRetry,
}: ReleaseGoalViewProps) {
  if (state.status === "idle" || state.status === "denied") return null

  if (state.status === "loading" && !state.goal && !state.canAttach) {
    return (
      <Plate as="section" tone="calm" cut="sm" className="rg-card" data-release-goal="" data-status="loading" role="status" aria-label="Release goal">
        <div className="rg-head">
          <p className="rg-kicker">Release goal</p>
        </div>
        <Skeleton lines={2} />
      </Plate>
    )
  }

  if (state.status === "error" && !state.goal && !state.canAttach) {
    return (
      <Plate as="section" tone="calm" cut="sm" className="rg-card" data-release-goal="" data-status="error" aria-label="Release goal">
        <div className="rg-head">
          <p className="rg-kicker">Release goal</p>
          <Tag tone="wait" size="sm" shape="dot">Unavailable</Tag>
        </div>
        <p className="rg-error" role="alert">{state.loadError || "Could not load the release goal right now."}</p>
        <div className="rg-actions">
          <Button kind="quiet" size="sm" onClick={onRetry}>Retry</Button>
        </div>
      </Plate>
    )
  }

  const { goal, options, canAttach, draftMetric, submitting, submitError, loadError } = state

  if (!goal && !canAttach) return null

  if (!goal) {
    const hasChoices = options.length > 0
    const validSelection = draftMetric && options.some(o => o.id === draftMetric)
    const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault()
      if (!hasChoices || !validSelection || submitting) return
      onAttach()
    }

    return (
      <Plate as="section" tone="calm" cut="sm" className="rg-card" data-release-goal="" data-status="attach" aria-label="Release goal">
        <div className="rg-head">
          <p className="rg-kicker">Release goal</p>
          <Tag tone="calm" size="sm" shape="dot">Optional</Tag>
        </div>
        {hasChoices ? (
          <form className="rg-form" onSubmit={handleSubmit}>
            <p className="rg-copy">Pick one approved metric to compare after delivery with the window before delivery.</p>
            <Field label="Approved metric" error={submitError}>
              <select
                className="rg-select"
                name="metric"
                value={validSelection ? draftMetric : ""}
                disabled={submitting}
                onChange={e => onSelectMetric(e.currentTarget.value)}
              >
                <option value="">Choose a metric</option>
                {options.map(option => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
              </select>
            </Field>
            <div className="rg-actions">
              <Button
                type="submit"
                kind="main"
                size="md"
                loading={submitting}
                disabled={!validSelection || submitting || !connected}
              >
                {submitting ? "Attaching…" : "Attach goal"}
              </Button>
            </div>
            {!connected && <p className="rg-note">Offline. Your choice stays here until you reconnect.</p>}
          </form>
        ) : (
          <p className="rg-copy">
            No approved metrics are available for this workspace yet. Add a metric to the approved catalog before attaching a release goal.
          </p>
        )}
        {loadError && (
          <div className="rg-refresh-row">
            <p className="rg-refresh-msg" role="alert">{loadError}</p>
            <Button kind="quiet" size="sm" onClick={onRetry}>Retry</Button>
          </div>
        )}
      </Plate>
    )
  }

  const tag = statusTagForGoal(goal)
  const vMeta = goal.verdict ? verdictMeta(goal.verdict) : undefined
  const showCompare = !!(goal.baseline || goal.outcome)
  const lowSampleNote = goal.verdict === "low-sample" && typeof goal.minSamples === "number"
    ? `At least ${formatSampleCount(goal.minSamples)} are needed in each window.`
    : undefined

  return (
    <Plate
      as="section"
      tone={tag.tone}
      cut="sm"
      className="rg-card"
      data-release-goal=""
      data-state={goal.state}
      data-verdict={goal.verdict ?? undefined}
      aria-label="Release goal"
    >
      <div className="rg-head">
        <div className="rg-title-wrap">
          <p className="rg-kicker">Release goal</p>
        </div>
        <Tag tone={tag.tone} size="sm" shape={tag.shape}>{tag.label}</Tag>
      </div>

      <h3 className="rg-metric">{goal.label}</h3>

      {goal.state === "waiting" && (
        <p className="rg-copy">
          Waiting for delivery. The 7-day check starts after this quest goes live.
        </p>
      )}

      {goal.state === "scheduled" && (
        <p className="rg-copy">
          {typeof goal.dueAt === "number"
            ? `Check scheduled for ${formatGoalDate(goal.dueAt)}. It compares the window before delivery with the 7 days after.`
            : "Check scheduled after delivery. It compares the window before delivery with the 7 days after."}
        </p>
      )}

      {goal.state === "unavailable" && !vMeta && (
        <p className="rg-copy">This metric is currently unavailable for comparison.</p>
      )}

      {vMeta && <p className="rg-copy">{vMeta.summary}</p>}
      {lowSampleNote && <p className="rg-note">{lowSampleNote}</p>}
      {goal.reason && <p className="rg-note">{goal.reason}</p>}

      {(typeof goal.dueAt === "number" || typeof goal.evaluatedAt === "number") && (
        <p className="rg-meta">
          {typeof goal.dueAt === "number" && (
            <span><span className="rg-meta-label">Due </span><span className="gk-num">{formatGoalDate(goal.dueAt)}</span></span>
          )}
          {typeof goal.evaluatedAt === "number" && (
            <span><span className="rg-meta-label">Checked </span><span className="gk-num">{formatGoalDate(goal.evaluatedAt)}</span></span>
          )}
        </p>
      )}

      {showCompare && (
        <div className="rg-compare">
          {goal.baseline && <ReleaseGoalWindow title="Before release" window={goal.baseline} />}
          {goal.outcome && <ReleaseGoalWindow title="After release" window={goal.outcome} />}
        </div>
      )}

      {loadError && (
        <div className="rg-refresh-row">
          <p className="rg-refresh-msg" role="alert">
            <Glyph name="info" size={14} /> {loadError}
          </p>
          <Button kind="quiet" size="sm" onClick={onRetry}>Retry</Button>
        </div>
      )}
    </Plate>
  )
}

export function ReleaseGoal(props: ReleaseGoalProps) {
  const { questId, canRead, questState, deliveredAt, connected, now: overrideNow } = props
  const identityKey = buildIdentityKey(props)
  const revalidateKey = `${questState ?? ""}:${deliveredAt ?? ""}:${connected ? 1 : 0}`

  const [store, setStore] = useState<KeyedState>(EMPTY_KEYED_STATE)
  const [retryTick, setRetryTick] = useState(0)

  const activeKeyRef = useRef(identityKey)
  const reqSeqRef = useRef(0)
  const postSeqRef = useRef(0)
  const getAbortRef = useRef<AbortController | null>(null)
  const postAbortRef = useRef<AbortController | null>(null)
  const submittingRef = useRef(false)
  const dueTriggeredRef = useRef<string | null>(null)

  activeKeyRef.current = identityKey

  // Synchronously hide private state from any prior identity or lost access.
  const viewState: ReleaseGoalViewState = canRead && store.key === identityKey ? store : EMPTY_VIEW_STATE

  // Abort in-flight work and clear private state whenever identity or read access changes.
  useEffect(() => {
    getAbortRef.current?.abort()
    getAbortRef.current = null
    postAbortRef.current?.abort()
    postAbortRef.current = null
    reqSeqRef.current += 1
    postSeqRef.current += 1
    submittingRef.current = false
    dueTriggeredRef.current = null
    setStore({ ...EMPTY_VIEW_STATE, key: identityKey })

    return () => {
      getAbortRef.current?.abort()
      postAbortRef.current?.abort()
      reqSeqRef.current += 1
      postSeqRef.current += 1
      submittingRef.current = false
    }
  }, [identityKey])

  // Fetch on mount and revalidate when delivery, connection, or explicit retry changes.
  useEffect(() => {
    if (!canRead || !questId) return
    const key = identityKey
    const seq = ++reqSeqRef.current
    const postSeq = postSeqRef.current
    getAbortRef.current?.abort()
    const ac = new AbortController()
    getAbortRef.current = ac

    setStore(prev => {
      if (prev.key !== key) return { ...EMPTY_VIEW_STATE, key, status: "loading" }
      if (prev.status === "denied") return prev
      if (prev.status === "ready") return { ...prev, loadError: undefined }
      return { ...prev, status: "loading", loadError: undefined }
    })

    const url = `/release-goal/${encodeURIComponent(questId)}`
    fetch(url, { method: "GET", credentials: "same-origin", cache: "no-store", signal: ac.signal })
      .then(async res => {
        if (ac.signal.aborted || activeKeyRef.current !== key || reqSeqRef.current !== seq || postSeqRef.current !== postSeq) {
          return
        }
        if (isAccessDeniedStatus(res.status)) {
          postAbortRef.current?.abort()
          submittingRef.current = false
          setStore({ ...EMPTY_VIEW_STATE, key, status: "denied" })
          return
        }
        if (!res.ok) {
          setStore(prev => {
            if (prev.key !== key || prev.status === "denied") return prev
            return {
              ...prev,
              status: prev.goal || prev.canAttach ? "ready" : "error",
              loadError: "Could not load the release goal right now.",
            }
          })
          return
        }
        let parsed: ReleaseGoalResponse | null = null
        try {
          parsed = parseResponse(await res.json())
        } catch {
          parsed = null
        }
        if (ac.signal.aborted || activeKeyRef.current !== key || reqSeqRef.current !== seq || postSeqRef.current !== postSeq) {
          return
        }
        if (!parsed) {
          setStore(prev => {
            if (prev.key !== key || prev.status === "denied") return prev
            return {
              ...prev,
              status: prev.goal || prev.canAttach ? "ready" : "error",
              loadError: "Could not read the release goal response.",
            }
          })
          return
        }
        const nextGoal = parsed.goal ? readGoalView(parsed.goal) : null
        setStore(prev => {
          if (prev.key !== key || prev.status === "denied") return prev
          const keepDraft = !nextGoal && parsed!.options.some(o => o.id === prev.draftMetric)
            ? prev.draftMetric
            : ""
          return {
            key,
            status: "ready",
            options: parsed!.options,
            goal: nextGoal,
            canAttach: parsed!.canAttach,
            draftMetric: keepDraft,
            submitting: prev.submitting,
            submitError: nextGoal ? undefined : prev.submitError,
            loadError: undefined,
          }
        })
      })
      .catch(() => {
        if (ac.signal.aborted || activeKeyRef.current !== key || reqSeqRef.current !== seq || postSeqRef.current !== postSeq) {
          return
        }
        setStore(prev => {
          if (prev.key !== key || prev.status === "denied") return prev
          return {
            ...prev,
            status: prev.goal || prev.canAttach ? "ready" : "error",
            loadError: "Could not load the release goal right now.",
          }
        })
      })

    return () => {
      ac.abort()
    }
  }, [canRead, identityKey, questId, revalidateKey, retryTick])

  // Revalidate once when a scheduled goal reaches its due time.
  const scheduledDueAt = viewState.goal?.state === "scheduled" ? viewState.goal.dueAt : undefined
  useEffect(() => {
    if (!canRead || typeof scheduledDueAt !== "number" || !Number.isFinite(scheduledDueAt)) return
    const marker = `${identityKey}:${scheduledDueAt}`
    const currentTime = overrideNow ?? Date.now()
    const remaining = scheduledDueAt - currentTime

    if (remaining <= 0) {
      if (dueTriggeredRef.current === marker) return
      dueTriggeredRef.current = marker
      setRetryTick(n => n + 1)
      return
    }

    if (overrideNow !== undefined) return

    const delay = Math.min(Math.max(remaining, 100), MAX_TIMEOUT_MS)
    const timer = setTimeout(() => {
      if (activeKeyRef.current !== identityKey) return
      if (Date.now() >= scheduledDueAt) {
        if (dueTriggeredRef.current === marker) return
        dueTriggeredRef.current = marker
      }
      setRetryTick(n => n + 1)
    }, delay)
    return () => clearTimeout(timer)
  }, [canRead, identityKey, overrideNow, scheduledDueAt])

  const handleSelectMetric = useCallback((metric: string) => {
    const key = activeKeyRef.current
    setStore(prev => {
      if (prev.key !== key || prev.status === "denied") return prev
      return { ...prev, draftMetric: metric, submitError: undefined }
    })
  }, [])

  const handleRetry = useCallback(() => {
    if (!canRead) return
    setRetryTick(n => n + 1)
  }, [canRead])

  const handleAttach = useCallback(() => {
    if (!canRead || !questId || submittingRef.current) return
    const key = activeKeyRef.current
    const current = store.key === key ? store : EMPTY_VIEW_STATE
    const metric = current.draftMetric
    if (!metric || !current.options.some(o => o.id === metric)) return

    submittingRef.current = true
    // Prevent any older GET in flight from overwriting this POST result.
    getAbortRef.current?.abort()
    reqSeqRef.current += 1
    const myPostSeq = ++postSeqRef.current
    postAbortRef.current?.abort()
    const ac = new AbortController()
    postAbortRef.current = ac

    setStore(prev => {
      if (prev.key !== key || prev.status === "denied") return prev
      return { ...prev, submitting: true, submitError: undefined }
    })

    const url = `/release-goal/${encodeURIComponent(questId)}`
    fetch(url, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ metric }),
      signal: ac.signal,
    })
      .then(async res => {
        if (ac.signal.aborted || activeKeyRef.current !== key || postSeqRef.current !== myPostSeq) {
          return
        }
        submittingRef.current = false
        if (isAccessDeniedStatus(res.status)) {
          getAbortRef.current?.abort()
          reqSeqRef.current += 1
          setStore({ ...EMPTY_VIEW_STATE, key, status: "denied" })
          return
        }
        if (!res.ok) {
          let message = "Could not attach this goal. Your selection was kept."
          try {
            const body = await res.json() as unknown
            if (isPlainRecord(body) && typeof body.error === "string" && body.error.trim()) {
              message = body.error.trim()
            }
          } catch {
            // Keep default message when response body is not JSON.
          }
          if (ac.signal.aborted || activeKeyRef.current !== key || postSeqRef.current !== myPostSeq) {
            return
          }
          setStore(prev => {
            if (prev.key !== key || prev.status === "denied") return prev
            return { ...prev, submitting: false, submitError: message }
          })
          return
        }
        let parsed: ReleaseGoalResponse | null = null
        try {
          parsed = parseResponse(await res.json())
        } catch {
          parsed = null
        }
        if (ac.signal.aborted || activeKeyRef.current !== key || postSeqRef.current !== myPostSeq) {
          return
        }
        if (!parsed) {
          setStore(prev => {
            if (prev.key !== key || prev.status === "denied") return prev
            return {
              ...prev,
              submitting: false,
              submitError: "Could not read the saved goal response. Your selection was kept.",
            }
          })
          return
        }
        const nextGoal = parsed.goal ? readGoalView(parsed.goal) : null
        // Abort any GET that may have started while this POST was in flight.
        getAbortRef.current?.abort()
        reqSeqRef.current += 1
        setStore(prev => {
          if (prev.key !== key || prev.status === "denied") return prev
          const keepDraft = !nextGoal ? prev.draftMetric : ""
          return {
            key,
            status: "ready",
            options: parsed!.options,
            goal: nextGoal,
            canAttach: parsed!.canAttach,
            draftMetric: keepDraft,
            submitting: false,
            submitError: undefined,
            loadError: undefined,
          }
        })
      })
      .catch(() => {
        if (ac.signal.aborted || activeKeyRef.current !== key || postSeqRef.current !== myPostSeq) {
          return
        }
        submittingRef.current = false
        setStore(prev => {
          if (prev.key !== key || prev.status === "denied") return prev
          return {
            ...prev,
            submitting: false,
            submitError: "Could not attach this goal. Your selection was kept.",
          }
        })
      })
  }, [canRead, questId, store])

  if (!canRead) return null

  return (
    <ReleaseGoalView
      state={viewState}
      connected={connected}
      onSelectMetric={handleSelectMetric}
      onAttach={handleAttach}
      onRetry={handleRetry}
    />
  )
}
