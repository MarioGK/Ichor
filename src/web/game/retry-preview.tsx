/** Accessible dark retry preview dialog shown before every quest `what: "again"` action. */
import { useCallback, useEffect, useId, useRef, useState } from "react"
import { questConfirmation } from "../../quest-confirmation.ts"
import { can } from "../../rights.ts"
import type { Project, Quest } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { Icon } from "../icons.tsx"
import {
  change,
  confirmQuestRetryChange,
  confirmQuestRetryOrder,
  liveSnapshot,
  registerRetryPreview,
  useConnectionState,
  useLiveSlice,
  type Answer,
  type State,
} from "../live.ts"
import { injectStyleOnce } from "../style-once.ts"
import { onWhere } from "../where.ts"
import { Button, Dialog, pushToast, Tag } from "./kit.tsx"
import { takeQueuedRetryCalls } from "./retry-preview-host.tsx"
import css from "./retry-preview.css" with { type: "text" }

injectStyleOnce("retry-preview", css)

export type RetryPreview = {
  kept: string[]
  repeat: string[]
  protected: string[]
  extraUsd: number | null
  confirmation: string
}

export type RetryCostInfo = {
  text: string
  accessible: string
  note: string
  unknown: boolean
}

export type RetryPreviewTarget = Pick<Quest, "id" | "n" | "title" | "project" | "state"> & {
  workspace: string
}

export type RetryPreviewStatus = "loading" | "ready" | "error" | "offline" | "stale"

export type RetryQuestPayload = {
  id: string
  what: "again"
  text?: string
  rejectState?: string
  rejectQuestion?: string
  helpWake?: number
  helpQuestion?: string
  confirmation?: string
  [key: string]: unknown
}

type PendingRequest = {
  seq: number
  source: "order" | "change"
  payload: RetryQuestPayload
  ms?: number
  target: RetryPreviewTarget
  reader: string
  hello: number
  openedConfirmation: string
  helpWake?: number
  helpQuestion?: string
  settled: boolean
  resolve?: (answer: Answer) => void
}

const PREVIEW_TIMEOUT_MS = 12_000
const PREVIEW_VISIBLE_COUNT = 5
const STALE_MESSAGE = "This quest has changed. Open it again to review it."
const STALE_OPEN_MESSAGE = "This quest changed while the preview was open. Nothing was started."
const OFFLINE_MESSAGE = "Reconnect to retry this quest. Nothing was started."
const LOST_MESSAGE = "Connection was lost. Reload the preview before trying again."
const BAD_PREVIEW_MESSAGE = "Could not read the retry preview. Nothing was started."

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string")
}

/** Validates and parses the ticketed `quest.retryPreview` JSON payload. */
export function parseRetryPreview(output: string | undefined): RetryPreview {
  if (!output) throw new Error(BAD_PREVIEW_MESSAGE)
  let raw: unknown
  try {
    raw = JSON.parse(output)
  } catch {
    throw new Error(BAD_PREVIEW_MESSAGE)
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(BAD_PREVIEW_MESSAGE)
  const obj = raw as Record<string, unknown>
  if (!isStringArray(obj.kept) || !isStringArray(obj.repeat) || !isStringArray(obj.protected)) {
    throw new Error(BAD_PREVIEW_MESSAGE)
  }
  const extra = obj.extraUsd
  if (extra !== null && (typeof extra !== "number" || !Number.isFinite(extra) || extra < 0)) {
    throw new Error(BAD_PREVIEW_MESSAGE)
  }
  if (typeof obj.confirmation !== "string" || !obj.confirmation.trim()) {
    throw new Error(BAD_PREVIEW_MESSAGE)
  }
  return {
    kept: obj.kept,
    repeat: obj.repeat,
    protected: obj.protected,
    extraUsd: extra,
    confirmation: obj.confirmation,
  }
}

/** Formats additional retry cost so unknown (`null`) and zero (`0`) are distinct visually and to screen readers. */
export function formatRetryCost(extraUsd: number | null): RetryCostInfo {
  if (extraUsd === null) {
    return {
      text: "Unknown",
      accessible: "Additional cost is unknown.",
      note: "Estimate unavailable — Ichor does not know the extra cost yet.",
      unknown: true,
    }
  }
  if (extraUsd === 0) {
    return {
      text: "$0",
      accessible: "Additional cost is $0 (no extra cost expected).",
      note: "No extra cost expected.",
      unknown: false,
    }
  }
  const text = extraUsd < 0.0001
    ? "<$0.0001"
    : extraUsd < 0.01
      ? `$${extraUsd.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`
      : `$${extraUsd.toFixed(2)}`
  return {
    text,
    accessible: `Estimated additional cost is ${text}.`,
    note: "Estimated for the steps that will run again.",
    unknown: false,
  }
}

function questContext(live: State, questId: string): { quest: Quest; project: Project } | undefined {
  const quest = live.quest.find(item => item.id === questId)
  if (!quest) return undefined
  const project = live.project.find(item => item.id === quest.project)
  if (!project) return undefined
  return { quest, project }
}

function matchesHelpContext(quest: Quest, helpWake?: number, helpQuestion?: string): boolean {
  if (helpWake === undefined && helpQuestion === undefined) return true
  if (quest.help?.state !== "asked") return false
  if (helpWake !== undefined && quest.help.n !== helpWake) return false
  if (helpQuestion !== undefined && quest.help.question !== helpQuestion) return false
  return true
}

// A preview contains the caller's projected task titles. The same quest may be visible to other readers.
function previewReader(me: State["me"], project: Project) {
  if (!me?.id || me.role === "guest" || ("trying" in me && me.trying)) return
  return JSON.stringify([me.id, me.role, project.id, !!project.projectOwner])
}

function stillMatches(req: PendingRequest, live: State): boolean {
  const ctx = questContext(live, req.target.id)
  if (!ctx || ctx.project.archived || ctx.quest.project !== req.target.project) return false
  if (req.hello !== live.hellos || req.reader !== previewReader(live.me, ctx.project)) return false
  if (!can(ctx.quest, "again")) return false
  if (!matchesHelpContext(ctx.quest, req.helpWake, req.helpQuestion)) return false
  return questConfirmation(ctx.quest, ctx.project) === req.openedConfirmation
}

function canReloadRequest(req: PendingRequest, live: State): boolean {
  if (live.state !== "open") return false
  const ctx = questContext(live, req.target.id)
  if (!ctx || ctx.project.archived || ctx.quest.project !== req.target.project) return false
  if (req.reader !== previewReader(live.me, ctx.project)) return false
  if (!can(ctx.quest, "again")) return false
  return matchesHelpContext(ctx.quest, req.helpWake, req.helpQuestion)
}

function settleRequest(req: PendingRequest, answer: Answer) {
  if (req.settled) return
  req.settled = true
  req.resolve?.(answer)
}

function PreviewSection({
  id,
  className,
  tone,
  icon,
  title,
  items,
  emptyText,
  dataAttr,
}: {
  id: string
  className: string
  tone: "bad" | "done" | "calm"
  icon: "alert" | "save" | "shield"
  title: string
  items: readonly string[]
  emptyText: string
  dataAttr: string
}) {
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const needsFold = items.length > PREVIEW_VISIBLE_COUNT + 1
  const shown = needsFold && !expanded ? items.slice(0, PREVIEW_VISIBLE_COUNT) : items
  const hiddenCount = items.length - shown.length

  return (
    <section
      className={`rp-section ${className}`}
      data-tone={tone}
      aria-labelledby={id}
      {...{ [dataAttr]: "" }}
    >
      <div className="rp-section-head">
        <h3 id={id} className="rp-section-title">
          <Icon name={icon} size={16} />
          <span>{title}</span>
        </h3>
        <Tag tone={tone} shape="none">{items.length}</Tag>
      </div>
      {items.length === 0 ? (
        <p className="rp-empty">{emptyText}</p>
      ) : (
        <>
          <ul id={listId} className="rp-list">
            {shown.map((item, i) => <li key={`${i}:${item}`}>{item}</li>)}
          </ul>
          {needsFold && (
            <Button
              kind="quiet"
              size="sm"
              className="rp-toggle"
              aria-expanded={expanded}
              aria-controls={listId}
              data-retry-expand={dataAttr}
              onClick={() => setExpanded(v => !v)}
            >
              {expanded ? "Show fewer" : `Show ${hiddenCount} more`}
            </Button>
          )}
        </>
      )}
    </section>
  )
}

export type RetryPreviewDialogProps = {
  open: boolean
  target: RetryPreviewTarget
  status: RetryPreviewStatus
  preview?: RetryPreview
  error?: string
  online: boolean
  busy?: boolean
  canReload?: boolean
  onConfirm: () => void
  onCancel: () => void
  onReload?: () => void
  portalTarget?: HTMLElement | null
}

/** Pure presentational dark dialog for previewing a quest retry before sending. */
export function RetryPreviewDialog({
  open,
  target,
  status,
  preview,
  error,
  online,
  busy = false,
  canReload = false,
  onConfirm,
  onCancel,
  onReload,
  portalTarget,
}: RetryPreviewDialogProps) {
  const repeatHeadingId = useId()
  const keptHeadingId = useId()
  const protectedHeadingId = useId()
  const canConfirm = online && status === "ready" && !!preview && !busy
  const cost = preview ? formatRetryCost(preview.extraUsd) : undefined
  const heading = target.n !== undefined ? `Try quest #${target.n} again?` : "Try this quest again?"

  return (
    <Dialog
      open={open}
      title={heading}
      tone="you"
      portalTarget={portalTarget}
      onClose={() => { if (!busy) onCancel() }}
      footer={
        <div className="rp-foot">
          <Button
            kind="quiet"
            data-retry-cancel
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            kind="you"
            data-retry-confirm
            icon={<Icon name="retry" size={16} />}
            disabled={!canConfirm}
            loading={busy}
            onClick={onConfirm}
          >
            Try again
          </Button>
        </div>
      }
    >
      <div className="rp-body" data-retry-preview-status={status}>
        <div className="rp-quest">
          <span className="rp-workspace">{target.workspace}</span>
          <p className="rp-title">{target.title}</p>
        </div>

        {status === "loading" && (
          <p className="rp-status" role="status" aria-live="polite">
            Checking what will run again and what stays safe…
          </p>
        )}

        {!online && (
          <p className="rp-alert" role="status" aria-live="polite">
            {OFFLINE_MESSAGE}
          </p>
        )}

        {online && (status === "error" || status === "stale" || status === "offline") && (
          <p className="rp-alert" role="alert">
            {error || (status === "stale" ? STALE_OPEN_MESSAGE : status === "offline" ? LOST_MESSAGE : BAD_PREVIEW_MESSAGE)}
          </p>
        )}

        {online && status !== "ready" && status !== "loading" && canReload && onReload && (
          <Button
            kind="quiet"
            size="sm"
            className="rp-retry-load"
            data-retry-reload
            icon={<Icon name="refresh" size={16} />}
            onClick={onReload}
          >
            Reload preview
          </Button>
        )}

        {online && status === "ready" && preview && cost && (
          <>
            <PreviewSection
              id={repeatHeadingId}
              className="rp-repeat"
              tone="bad"
              icon="alert"
              title="Will run again"
              items={preview.repeat}
              emptyText="No failed step is listed to repeat."
              dataAttr="data-retry-repeat"
            />

            <div className="rp-cost" data-retry-cost="" data-unknown={cost.unknown || undefined}>
              <span className="rp-cost-label">
                <Icon name="cost" size={16} />
                <span>Additional cost</span>
              </span>
              <strong className="rp-cost-value" aria-label={cost.accessible}>
                {cost.text}
              </strong>
              <p className="rp-cost-note">{cost.note}</p>
            </div>

            <PreviewSection
              id={keptHeadingId}
              className="rp-kept"
              tone="done"
              icon="save"
              title="Kept as is"
              items={preview.kept}
              emptyText="No finished steps will be kept."
              dataAttr="data-retry-kept"
            />

            <PreviewSection
              id={protectedHeadingId}
              className="rp-protected"
              tone="calm"
              icon="shield"
              title="Protected work"
              items={preview.protected}
              emptyText="No separate protected work listed."
              dataAttr="data-retry-protected"
            />

            {error && (
              <p className="rp-alert" role="alert">{error}</p>
            )}
          </>
        )}
      </div>
    </Dialog>
  )
}

/** Global host mounted once in src/web/app.tsx; intercepts every quest `what: "again"` order/change. */
export function RetryPreviewHost() {
  const [req, setReq] = useState<PendingRequest>()
  const [status, setStatus] = useState<RetryPreviewStatus>("loading")
  const [preview, setPreview] = useState<RetryPreview>()
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [lostConnection, setLostConnection] = useState(false)

  const connectionState = useConnectionState()
  const online = connectionState === "open"
  const activeId = req?.target.id
  // Subscribe to the active quest/project slice so live updates immediately catch staleness.
  const watched = useLiveSlice(s => {
    if (!activeId) return undefined
    const q = s.quest.find(item => item.id === activeId)
    const p = q && s.project.find(item => item.id === q.project)
    return q && p ? { reader: previewReader(s.me, p), hello: s.hellos, confirmation: questConfirmation(q, p),
      archived: !!p.archived, canAgain: can(q, "again"), helpState: q.help?.state, helpN: q.help?.n, helpQuestion: q.help?.question } : null
  })
  const accessible = !!req && !!watched && !watched.archived && watched.canAgain && watched.reader === req.reader

  const seqRef = useRef(0)
  const activeRef = useRef<PendingRequest | undefined>(undefined)
  const submittingRef = useRef(false)
  const lostRef = useRef(false)
  const onlineRef = useRef(online)
  onlineRef.current = online

  const closeAndSettle = useCallback((answer: Answer) => {
    seqRef.current += 1
    const current = activeRef.current
    activeRef.current = undefined
    submittingRef.current = false
    lostRef.current = false
    setReq(undefined)
    setPreview(undefined)
    setError("")
    setBusy(false)
    setLostConnection(false)
    setStatus("loading")
    if (current) settleRequest(current, answer)
  }, [])

  useEffect(() => {
    if (req && !accessible && activeRef.current === req) closeAndSettle({ ok: false, why: "", cancelled: true })
  }, [req, accessible, closeAndSettle])

  const fetchPreview = useCallback((current: PendingRequest) => {
    const seq = ++seqRef.current
    current.seq = seq
    lostRef.current = false
    setLostConnection(false)
    setStatus("loading")
    setPreview(undefined)
    setError("")
    setBusy(false)
    submittingRef.current = false

    void change("quest.retryPreview", { id: current.target.id, what: "again" }, PREVIEW_TIMEOUT_MS).then(answer => {
      if (seqRef.current !== seq || activeRef.current !== current || current.settled) return
      if (!onlineRef.current || liveSnapshot().state !== "open" || lostRef.current) {
        setStatus("offline")
        setError(OFFLINE_MESSAGE)
        return
      }
      if (!stillMatches(current, liveSnapshot())) {
        setStatus("stale")
        setError(STALE_OPEN_MESSAGE)
        return
      }
      if (!answer.ok) {
        setStatus(answer.offline ? "offline" : "error")
        setError(answer.why || BAD_PREVIEW_MESSAGE)
        return
      }
      try {
        const parsed = parseRetryPreview(answer.output)
        setPreview(parsed)
        setStatus("ready")
      } catch {
        setStatus("error")
        setError(BAD_PREVIEW_MESSAGE)
      }
    }).catch(() => {
      if (seqRef.current !== seq || activeRef.current !== current || current.settled) return
      setStatus("error")
      setError(BAD_PREVIEW_MESSAGE)
    })
  }, [])

  const openPreview = useCallback((
    source: "order" | "change",
    raw: object,
    ms?: number,
    resolve?: (answer: Answer) => void,
  ): boolean => {
    const payload = { ...(raw as RetryQuestPayload), what: "again" as const }
    if (typeof payload.id !== "string" || !payload.id) {
      resolve?.({ ok: false, why: STALE_MESSAGE })
      return false
    }
    const live = liveSnapshot()
    if (live.state !== "open") {
      resolve?.({ ok: false, why: "No connection.", offline: true })
      return false
    }
    const ctx = questContext(live, payload.id)
    const reader = ctx && previewReader(live.me, ctx.project)
    if (!ctx || !reader || ctx.project.archived || !can(ctx.quest, "again")) {
      if (source === "order") pushToast(STALE_MESSAGE, { tone: "wait" })
      resolve?.({ ok: false, why: STALE_MESSAGE })
      return false
    }
    const openedConfirmation = questConfirmation(ctx.quest, ctx.project)
    if (typeof payload.confirmation === "string" && payload.confirmation !== openedConfirmation) {
      if (source === "order") pushToast(STALE_MESSAGE, { tone: "wait" })
      resolve?.({ ok: false, why: STALE_MESSAGE })
      return false
    }
    const helpWake = typeof payload.helpWake === "number" ? payload.helpWake : undefined
    const helpQuestion = typeof payload.helpQuestion === "string" ? payload.helpQuestion : undefined
    if (!matchesHelpContext(ctx.quest, helpWake, helpQuestion)) {
      if (source === "order") pushToast(STALE_MESSAGE, { tone: "wait" })
      resolve?.({ ok: false, why: STALE_MESSAGE })
      return false
    }
    // Avoid stacking or double-opening a preview for the same active quest.
    if (activeRef.current?.target.id === ctx.quest.id && !activeRef.current.settled) {
      resolve?.({ ok: false, why: "", cancelled: true })
      return false
    }
    // Cancel any previous pending preview cleanly before opening the new one.
    if (activeRef.current) {
      settleRequest(activeRef.current, { ok: false, why: "", cancelled: true })
    }

    const next: PendingRequest = {
      seq: 0,
      source,
      payload,
      reader,
      hello: live.hellos,
      ms,
      target: {
        id: ctx.quest.id,
        n: ctx.quest.n,
        title: ctx.quest.title,
        project: ctx.quest.project,
        state: ctx.quest.state,
        workspace: ctx.project.name,
      },
      openedConfirmation,
      helpWake,
      helpQuestion,
      settled: false,
      resolve,
    }
    activeRef.current = next
    setReq(next)
    fetchPreview(next)
    return true
  }, [fetchPreview])

  // Register global interception in src/web/live.ts and dismiss on navigation/unmount.
  useEffect(() => {
    const handler = {
      order: (raw: object) => {
        openPreview("order", raw)
        return false
      },
      change: (raw: object, ms?: number) => new Promise<Answer>(resolve => {
        openPreview("change", raw, ms, resolve)
      }),
    }
    registerRetryPreview(handler)
    const releaseQueue = takeQueuedRetryCalls(handler)
    const offWhere = onWhere(() => closeAndSettle({ ok: false, why: "", cancelled: true }))
    return () => {
      releaseQueue()
      registerRetryPreview(undefined)
      offWhere()
      seqRef.current += 1
      const current = activeRef.current
      activeRef.current = undefined
      if (current) settleRequest(current, { ok: false, why: "", cancelled: true })
    }
  }, [openPreview, closeAndSettle])

  // Track disconnect while open so a pre-disconnect preview cannot be confirmed blindly after reconnect.
  useEffect(() => {
    if (!req) return
    if (!online) {
      lostRef.current = true
      setLostConnection(true)
      if (!submittingRef.current) {
        setStatus("offline")
        setError(OFFLINE_MESSAGE)
      }
    } else if (lostConnection && status === "offline" && !submittingRef.current) {
      setError(LOST_MESSAGE)
    }
  }, [req, online, lostConnection, status])

  // Detect live quest changes while the preview is open.
  useEffect(() => {
    if (!req || submittingRef.current) return
    if (status !== "loading" && status !== "ready") return
    if (watched === undefined) return
    if (watched && watched.hello !== req.hello) {
      setStatus("offline")
      setError(LOST_MESSAGE)
      return
    }
    if (watched === null || watched.confirmation !== req.openedConfirmation) {
      setStatus("stale")
      setError(STALE_OPEN_MESSAGE)
      return
    }
    if (req.helpWake !== undefined && (watched.helpState !== "asked" || watched.helpN !== req.helpWake)) {
      setStatus("stale")
      setError(STALE_OPEN_MESSAGE)
      return
    }
    if (req.helpQuestion !== undefined && (watched.helpState !== "asked" || watched.helpQuestion !== req.helpQuestion)) {
      setStatus("stale")
      setError(STALE_OPEN_MESSAGE)
    }
  }, [req, watched, status])

  const handleConfirm = useCallback(async () => {
    const current = activeRef.current
    if (!current || current.settled || submittingRef.current || status !== "ready" || !preview) return
    const live = liveSnapshot()
    if (live.state !== "open" || lostRef.current) {
      setStatus("offline")
      setError(lostRef.current ? LOST_MESSAGE : OFFLINE_MESSAGE)
      return
    }
    if (!stillMatches(current, live)) {
      setStatus("stale")
      setError(STALE_OPEN_MESSAGE)
      return
    }
    const confirmedPayload = {
      ...current.payload,
      what: "again" as const,
      confirmation: preview.confirmation,
    }
    submittingRef.current = true
    setBusy(true)
    setError("")

    if (current.source === "order") {
      const sent = confirmQuestRetryOrder(confirmedPayload)
      if (sent) {
        feel("send")
        const label = current.target.n !== undefined ? `#${current.target.n} ${current.target.title}` : current.target.title
        pushToast(`Sent “Try again” to ${label}`, { tone: "run" })
        closeAndSettle({ ok: true })
      } else {
        submittingRef.current = false
        setBusy(false)
        setStatus("offline")
        setError(OFFLINE_MESSAGE)
      }
      return
    }

    try {
      const result = await confirmQuestRetryChange(confirmedPayload, current.ms)
      if (activeRef.current !== current || current.settled) return
      if (result.ok) {
        closeAndSettle(result)
      } else {
        submittingRef.current = false
        setBusy(false)
        setStatus(result.offline ? "offline" : "error")
        setError(result.why || "Could not retry this quest.")
      }
    } catch {
      if (activeRef.current !== current || current.settled) return
      submittingRef.current = false
      setBusy(false)
      setStatus("error")
      setError("Ichor could not confirm the retry. Check the quest before trying again.")
    }
  }, [status, preview, closeAndSettle])

  const handleReload = useCallback(() => {
    const current = activeRef.current
    if (!current || current.settled || submittingRef.current) return
    const live = liveSnapshot()
    if (!canReloadRequest(current, live)) {
      setStatus("stale")
      setError(STALE_OPEN_MESSAGE)
      return
    }
    const ctx = questContext(live, current.target.id)
    if (!ctx) return
    current.hello = live.hellos
    current.openedConfirmation = questConfirmation(ctx.quest, ctx.project)
    current.target = {
      ...current.target,
      n: ctx.quest.n,
      title: ctx.quest.title,
      state: ctx.quest.state,
      workspace: ctx.project.name,
    }
    fetchPreview(current)
  }, [fetchPreview])

  if (!req || !accessible) return null
  const canReload = canReloadRequest(req, liveSnapshot())

  return (
    <RetryPreviewDialog
      open
      target={req.target}
      status={status}
      preview={preview}
      error={error}
      online={online}
      busy={busy}
      canReload={canReload}
      onConfirm={() => void handleConfirm()}
      onCancel={() => { if (!submittingRef.current) closeAndSettle({ ok: false, why: "", cancelled: true }) }}
      onReload={handleReload}
    />
  )
}
