/**
 * Lazy quest-local Release Goal card and 7-day comparison view.
 * Loaded on demand by src/web/game/quest.tsx so first-page weight stays small.
 * Uses only component-local React state (never shared store or persistent storage).
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react"
import type { GoalSample, GoalView } from "../../release-metrics.ts"
import { injectStyleOnce } from "../style-once.ts"
import { Button, Field, Glyph, Plate, Skeleton, Tag } from "./kit.tsx"
import type { Tone } from "./types.ts"
import css from "./release-goal.css" with { type: "text" }

injectStyleOnce("release-goal", css)

const MAX_TIMEOUT_MS = 2_147_483_647

export type GoalVerdict = GoalView["verdict"]

const GOAL_VERDICTS: ReadonlySet<GoalVerdict> = new Set<GoalVerdict>([
  "waiting",
  "scheduled",
  "improved",
  "worse",
  "inconclusive",
  "missing",
  "low-sample",
  "unavailable",
])

export type ReleaseGoalOption = {
  id: string
  label: string
  unit: "ms"
}

export type ReleaseGoalResponse = {
  options: ReleaseGoalOption[]
  goal: GoalView | null
  canAttach: boolean
}

export type ResolvedGoalSample = GoalSample & {
  unit: string
}

export type NormalizedGoal = {
  metric: string
  label: string
  unit: string
  verdict: GoalVerdict
  deliveredAt?: number
  dueAt?: number
  baseline?: ResolvedGoalSample
  outcome?: ResolvedGoalSample
}

export type ReleaseGoalProps = {
  questId: string
  workspaceId?: string
  userId?: string
  role?: string
  reconnectKey?: number
  canRead: boolean
  questState?: string
  deliveredAt?: number
  connected: boolean
  /** Controllable current-time input for refresh scheduling (distinct from frozen completion clock). */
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isGoalVerdict(value: unknown): value is GoalVerdict {
  return typeof value === "string" && GOAL_VERDICTS.has(value as GoalVerdict)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function parseGoalSample(raw: unknown): GoalSample | undefined {
  if (!isPlainRecord(raw)) return undefined
  const { value, n, from, to } = raw
  if (value !== null && !isFiniteNumber(value)) return undefined
  if (!isFiniteNumber(n) || !Number.isInteger(n) || n < 0) return undefined
  if (!isFiniteNumber(from) || !isFiniteNumber(to)) return undefined
  return { value, n, from, to }
}

function parseGoalView(raw: unknown): GoalView | null {
  if (!isPlainRecord(raw)) return null
  if (typeof raw.metric !== "string" || !raw.metric.trim()) return null
  if (!isGoalVerdict(raw.verdict)) return null

  const goal: GoalView = {
    metric: raw.metric.trim(),
    verdict: raw.verdict,
  }

  if (raw.deliveredAt !== undefined) {
    if (!isFiniteNumber(raw.deliveredAt)) return null
    goal.deliveredAt = raw.deliveredAt
  }
  if (raw.dueAt !== undefined) {
    if (!isFiniteNumber(raw.dueAt)) return null
    goal.dueAt = raw.dueAt
  }
  if (raw.baseline !== undefined) {
    const baseline = parseGoalSample(raw.baseline)
    if (!baseline) return null
    goal.baseline = baseline
  }
  if (raw.outcome !== undefined) {
    const outcome = parseGoalSample(raw.outcome)
    if (!outcome) return null
    goal.outcome = outcome
  }

  return goal
}

function parseResponse(raw: unknown): ReleaseGoalResponse | null {
  if (!isPlainRecord(raw)) return null
  if (!Array.isArray(raw.options) || typeof raw.canAttach !== "boolean") return null

  const options: ReleaseGoalOption[] = []
  for (const item of raw.options) {
    if (!isPlainRecord(item) || typeof item.id !== "string" || typeof item.label !== "string") {
      return null
    }
    if (item.unit !== "ms") return null
    const id = item.id.trim()
    const label = item.label.trim()
    if (!id || !label) continue
    options.push({ id, label, unit: "ms" })
  }

  if (raw.goal === null) {
    return { options, goal: null, canAttach: raw.canAttach }
  }

  const goal = parseGoalView(raw.goal)
  if (!goal) return null

  return { options, goal, canAttach: raw.canAttach }
}

/**
 * Reconciles server `GoalView` and `GoalSample` with approved option metadata.
 * Resolves label and unit only from matching approved options and never derives
 * verdicts from dates, invents counts, or treats zero values as missing.
 */
export function readGoalView(
  goal: GoalView,
  options: readonly ReleaseGoalOption[],
): NormalizedGoal {
  const matched = options.find(o => o.id === goal.metric)
  if (!matched) return { metric: goal.metric, label: "Unknown metric", unit: "", verdict: "unavailable" }
  const unit = matched.unit
  const resolveSample = (sample: GoalSample | undefined): ResolvedGoalSample | undefined => {
    if (!sample) return undefined
    return {
      value: sample.value,
      n: sample.n,
      from: sample.from,
      to: sample.to,
      unit,
    }
  }
  return {
    metric: goal.metric,
    label: matched.label,
    unit,
    verdict: goal.verdict,
    deliveredAt: goal.deliveredAt,
    dueAt: goal.dueAt,
    baseline: resolveSample(goal.baseline),
    outcome: resolveSample(goal.outcome),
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

export function formatSampleCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "Sample count unavailable"
  const count = Math.round(n)
  return count === 1 ? "1 sample" : `${count} samples`
}

export function verdictMeta(verdict: GoalVerdict): {
  label: string
  tone: Tone
  shape: "check" | "repair" | "dot"
  summary: string
} {
  switch (verdict) {
    case "waiting":
      return {
        label: "Waiting",
        tone: "calm",
        shape: "dot",
        summary: "Waiting for delivery. The 7-day check starts after this quest goes live.",
      }
    case "scheduled":
      return {
        label: "Scheduled",
        tone: "wait",
        shape: "dot",
        summary: "Check scheduled after delivery. It compares the 7 days before delivery with the 7 days after.",
      }
    case "improved":
      return {
        label: "Improved",
        tone: "done",
        shape: "check",
        summary: "The following week was faster than the week before delivery. Other changes may also affect this metric.",
      }
    case "worse":
      return {
        label: "Worse",
        tone: "bad",
        shape: "repair",
        summary: "The following week was slower than the week before delivery. Other changes may also affect this metric.",
      }
    case "inconclusive":
      return {
        label: "Inconclusive",
        tone: "calm",
        shape: "dot",
        summary: "The two weekly ranges overlap, so this comparison is inconclusive. Other changes may also affect this metric.",
      }
    case "missing":
      return {
        label: "Missing data",
        tone: "calm",
        shape: "dot",
        summary: "Data was missing for one or both comparison weeks, so this check cannot tell which way the metric moved.",
      }
    case "low-sample":
      return {
        label: "Low sample",
        tone: "wait",
        shape: "dot",
        summary: "Too few samples were recorded. At least 7 samples are needed in each week.",
      }
    case "unavailable":
      return {
        label: "Unavailable",
        tone: "wait",
        shape: "dot",
        summary: "This metric is unavailable for comparison right now.",
      }
  }
}

function ReleaseGoalWindow({ title, sample }: { title: string; sample: ResolvedGoalSample }) {
  return (
    <div className="rg-window">
      <p className="rg-window-head">{title}</p>
      <p className="rg-window-val">{formatMetricValue(sample.value, sample.unit)}</p>
      <p className="rg-window-sub">{formatWindowRange(sample.from, sample.to)}</p>
      <p className="rg-window-sub gk-num">{formatSampleCount(sample.n)}</p>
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
      <Plate as="section" tone="calm" cut="sm" className="rg-card" data-release-goal="" data-state="loading" role="status" aria-label="Release goal">
        <div className="rg-head">
          <p className="rg-kicker">Release goal</p>
        </div>
        <Skeleton lines={2} />
      </Plate>
    )
  }

  if (state.status === "error" && !state.goal && !state.canAttach) {
    return (
      <Plate as="section" tone="calm" cut="sm" className="rg-card" data-release-goal="" data-state="error" aria-label="Release goal">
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
      if (!hasChoices || !validSelection || submitting || !connected) return
      onAttach()
    }

    return (
      <Plate as="section" tone="calm" cut="sm" className="rg-card" data-release-goal="" data-state="attach" aria-label="Release goal">
        <div className="rg-head">
          <p className="rg-kicker">Release goal</p>
          <Tag tone="calm" size="sm" shape="dot">Optional</Tag>
        </div>
        {hasChoices ? (
          <form className="rg-form" onSubmit={handleSubmit}>
            <p className="rg-copy">Pick one approved metric to compare the week before delivery with the week after.</p>
            {options.map(option => (
              <Field key={option.id} className="rg-choice" label={option.label}
                error={draftMetric === option.id ? submitError : undefined}>
                <input
                  type="checkbox"
                  name="metric"
                  value={option.id}
                  checked={draftMetric === option.id}
                  disabled={submitting}
                  onChange={e => onSelectMetric(e.currentTarget.checked ? option.id : "")}
                />
              </Field>
            ))}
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
            No approved metrics are available for this workspace yet.
          </p>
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

  const meta = verdictMeta(goal.verdict)
  const showCompare = !!(goal.baseline || goal.outcome)
  const scheduledLine = goal.verdict === "scheduled" && typeof goal.dueAt === "number"
    ? `Check scheduled for ${formatGoalDate(goal.dueAt)}. It compares the 7 days before delivery with the 7 days after.`
    : meta.summary

  return (
    <Plate
      as="section"
      tone={meta.tone}
      cut="sm"
      className="rg-card"
      data-release-goal=""
      data-state={goal.verdict}
      data-verdict={goal.verdict}
      aria-label="Release goal"
    >
      <div className="rg-head">
        <div className="rg-title-wrap">
          <p className="rg-kicker">Release goal</p>
        </div>
        <Tag tone={meta.tone} size="sm" shape={meta.shape}>{meta.label}</Tag>
      </div>

      <h3 className="rg-metric">{goal.label}</h3>

      <p className="rg-copy">{scheduledLine}</p>

      {(typeof goal.deliveredAt === "number" || typeof goal.dueAt === "number") && (
        <p className="rg-meta">
          {typeof goal.deliveredAt === "number" && (
            <span><span className="rg-meta-label">Delivered </span><span className="gk-num">{formatGoalDate(goal.deliveredAt)}</span></span>
          )}
          {typeof goal.dueAt === "number" && (
            <span><span className="rg-meta-label">Due </span><span className="gk-num">{formatGoalDate(goal.dueAt)}</span></span>
          )}
        </p>
      )}

      {showCompare && (
        <div className="rg-compare">
          {goal.baseline && <ReleaseGoalWindow title="Before delivery" sample={goal.baseline} />}
          {goal.outcome && <ReleaseGoalWindow title="After delivery" sample={goal.outcome} />}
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
  const {
    questId,
    canRead,
    questState,
    deliveredAt,
    connected,
    reconnectKey = 0,
    now: overrideNow,
  } = props
  const identityKey = buildIdentityKey(props)
  const revalidateKey = `${questState ?? ""}:${deliveredAt ?? ""}:${connected ? 1 : 0}:${reconnectKey}`

  const [store, setStore] = useState<KeyedState>(EMPTY_KEYED_STATE)
  const [retryTick, setRetryTick] = useState(0)

  const activeKeyRef = useRef(identityKey)
  const storeRef = useRef(store)
  const reqSeqRef = useRef(0)
  const postSeqRef = useRef(0)
  const getAbortRef = useRef<AbortController | null>(null)
  const postAbortRef = useRef<AbortController | null>(null)
  const submittingRef = useRef(false)
  const dueTriggeredRef = useRef<string | null>(null)

  activeKeyRef.current = identityKey
  storeRef.current = store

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

  // Fetch on mount and revalidate when delivery, connection, reconnectKey, or explicit retry changes.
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
        const nextGoal = parsed.goal ? readGoalView(parsed.goal, parsed.options) : null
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

  // Revalidate once when a scheduled goal reaches its due time, using the controllable clock.
  // Never derives or displays a verdict locally before the server responds.
  const scheduledDueAt = viewState.goal?.verdict === "scheduled" ? viewState.goal.dueAt : undefined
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

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      if (cancelled || activeKeyRef.current !== identityKey) return
      const left = scheduledDueAt - Date.now()
      if (left <= 0) {
        if (dueTriggeredRef.current === marker) return
        dueTriggeredRef.current = marker
        setRetryTick(n => n + 1)
        return
      }
      timer = setTimeout(schedule, Math.min(Math.max(left, 100), MAX_TIMEOUT_MS))
    }
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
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
    const prevStore = storeRef.current
    const current = prevStore.key === key ? prevStore : EMPTY_VIEW_STATE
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
          // On conflict, refresh so the already-attached goal replaces the form.
          if (res.status === 409) {
            setRetryTick(n => n + 1)
          }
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
        const nextGoal = parsed.goal ? readGoalView(parsed.goal, parsed.options) : null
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
  }, [canRead, questId])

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
