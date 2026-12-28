/** Shared plain-status pieces for quest cards, sheets and the quest page: NowNext, EtaLine, StepLine, MainButton. */
import { memo, useCallback, useId, useMemo } from "react"
import { eta, steps, type EtaPresentation, type QuestEta, type QuestStep, type Status, type Usual } from "../status.ts"
import type { EtaRevision } from "../status/eta-revision.ts"
import type { Quest, Task } from "../types.ts"
import { useEtaRevision } from "./eta-revision.ts"
import { etaSeenRef } from "./eta-seen.ts"
import { formatEtaRevision } from "./eta-time.ts"
import { Button, useSlowClock } from "./game/kit.tsx"
import { LimitModels } from "./model-places.tsx"
import { Icon, over, span, useNow } from "./ui.tsx"
import { injectStyleOnce } from "./style-once.ts"
import nowCss from "./now.css" with { type: "text" }

injectStyleOnce("now", nowCss)

/** What happens now (largest), what comes next, and what the owner has to do. */
export const NowNext = memo(function NowNext({ status, large }: { status: Status; large?: boolean }) {
  return <div className="nownext" data-needs={status.needs || undefined} data-large={large || undefined} aria-live="polite" aria-atomic="true">
    <p className="nownext-now">{status.now}</p>
    <p className="nownext-next">{status.next}</p>
    <p className="nownext-you" data-needs={status.needs || undefined}>{status.you}</p>
  </div>
}, (a, b) =>
  a.large === b.large
  && a.status.now === b.status.now
  && a.status.next === b.status.next
  && a.status.you === b.status.you
  && a.status.needs === b.status.needs,
)

function StepMark({ step, state, first }: { step: QuestStep["step"]; state: QuestStep["state"]; first?: boolean }) {
  const name = state === "done" ? "check" : state === "now" ? "now" : state === "stuck" ? "alert" : "empty"
  return <span
    className="step-mark"
    data-step-state={state}
    data-way-start={first ? "" : undefined}
    data-goal={step === "live" ? "" : undefined}
    aria-hidden="true"
  >
    <Icon name={name} size={18} />
  </span>
}

function fmtEtaMinutes(mins: number): string {
  const m = Math.max(0, Math.round(mins))
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  const rem = m % 60
  return rem ? `${h} h ${rem}` : `${h} h`
}

function unitWord(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/** Natural singular/plural signed minute difference: positive means later, negative means earlier. */
export function formatEtaDelta(deltaMin: number): string {
  const abs = Math.abs(Math.round(deltaMin))
  const dir = deltaMin > 0 ? "later" : "earlier"
  if (abs < 60) return `${unitWord(abs, "minute", "minutes")} ${dir}`
  const h = Math.floor(abs / 60)
  const rem = abs % 60
  return rem
    ? `${unitWord(h, "hour", "hours")} ${unitWord(rem, "minute", "minutes")} ${dir}`
    : `${unitWord(h, "hour", "hours")} ${dir}`
}

/** Plain-English comparison between previous and current displayed estimate bounds. */
export function formatEtaRevisionText(revision: EtaRevision): string {
  const label = revision.bound === "upperMin" ? "at most" : "about"
  const prev = `${label} ${fmtEtaMinutes(revision.previousMin)}`
  const curr = `${label} ${fmtEtaMinutes(revision.currentMin)}`
  const delta = formatEtaDelta(revision.deltaMin)
  const reason = revision.reason?.trim()
  return reason
    ? `Was ${prev}, now ${curr} (${delta} because ${reason}).`
    : `Was ${prev}, now ${curr} (${delta}).`
}

function hasUsableRevision(revision?: EtaRevision): revision is EtaRevision {
  return Boolean(
    revision
    && Number.isFinite(revision.previousMin)
    && Number.isFinite(revision.currentMin)
    && Number.isFinite(revision.deltaMin)
    && revision.deltaMin !== 0,
  )
}

/** Renders the revision comparison beside the main estimate line, without aria-live. */
export function EtaRevisionLine({ revision }: { revision: EtaRevision }) {
  if (!hasUsableRevision(revision)) return null
  const reason = revision.reason?.trim() || undefined
  const direction = revision.deltaMin > 0 ? "later" : "earlier"
  const text = formatEtaRevisionText({ ...revision, reason })
  return <p
    className="eta-line-revision"
    data-bound={revision.bound}
    data-direction={direction}
    data-reason={reason ? "true" : undefined}
  >
    {direction === "later" && reason && <span className="eta-line-mark" aria-hidden="true">!</span>}
    <span>{text}</span>
  </p>
}

/** Presentational ETA block so revision wording and reason suppression can be checked directly. */
export function EtaLineView({
  eta: est,
  large,
  id,
  revision,
  tracking,
  mainRef,
}: {
  eta: QuestEta
  large?: boolean
  id?: string
  revision?: EtaRevision
  tracking?: boolean
  mainRef?: (node: HTMLElement | null) => void | (() => void)
}) {
  const showRevision = hasUsableRevision(revision)
  // Replayed event times cannot stand in for an owner’s previous visible estimate.
  const replay = tracking || showRevision ? null : formatEtaRevision(est.revision, est.longer)
  const showLonger = !showRevision && Boolean(est.longer)
  return <div
    id={id}
    className="eta-line"
    data-large={large || undefined}
    data-known={est.known ? "true" : "false"}
    data-longer={showLonger ? "true" : undefined}
    data-revised={showRevision ? "true" : undefined}
  >
    <p className="eta-line-main" ref={mainRef}>{est.text}</p>
    {showRevision && revision && <EtaRevisionLine revision={revision} />}
    {est.stepText && <p className="eta-line-step">{est.stepText}</p>}
    {replay && <p
      className="eta-line-revision"
      data-delta={replay.deltaMinutes === 0 ? "0" : replay.deltaMinutes > 0 ? "up" : "down"}
    >{replay.text}</p>}
    {showLonger && est.longer && <p className="eta-line-longer">
      <span className="eta-line-mark" aria-hidden="true">!</span>
      <span>{est.longer}</span>
    </p>}
  </div>
}

function samePresentation(a?: EtaPresentation, b?: EtaPresentation): boolean {
  return a?.quest === b?.quest
    && a?.middleMin === b?.middleMin
    && a?.upperMin === b?.upperMin
    && a?.start === b?.start
    && a?.target === b?.target
    && a?.version === b?.version
}

function sameEta(a?: QuestEta, b?: QuestEta): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.known === b.known
    && a.middle === b.middle
    && a.low === b.low
    && a.high === b.high
    && a.atMostOnly === b.atMostOnly
    && a.waitsFor === b.waitsFor
    && a.text === b.text
    && a.stepText === b.stepText
    && a.short === b.short
    && a.longer === b.longer
    && a.reasonAt === b.reasonAt
    && a.reasonBound === b.reasonBound
    && a.blockerN === b.blockerN
    && a.revision?.fromAt === b.revision?.fromAt
    && a.revision?.toAt === b.revision?.toAt
    && a.revision?.reason === b.revision?.reason
    && a.step?.step === b.step?.step
    && a.step?.middle === b.step?.middle
    && a.step?.high === b.step?.high
    && samePresentation(a.presentation, b.presentation)
    && samePresentation(a.shortPresentation, b.shortPresentation)
}

/** Honest time estimate from status.ts eta(): whole quest first, revision/step below, longer reason with sign + colour. Never aria-live. */
export const EtaLine = memo(function EtaLine({
  eta: est,
  large,
  id,
}: {
  eta?: QuestEta
  large?: boolean
  id?: string
}) {
  const { ref: revisionRef, revision, tracking } = useEtaRevision(est)
  const seenQuest = est?.presentation?.quest
  const seenText = est?.text
  const seenRef = useMemo(
    () => etaSeenRef(seenQuest, "full", seenText),
    [seenQuest, seenText],
  )
  const mainRef = useCallback((node: HTMLElement | null) => {
    seenRef(node)
    revisionRef(node)
    return () => {
      revisionRef(null)
      seenRef(null)
    }
  }, [seenRef, revisionRef])
  if (!est) return null
  return <EtaLineView eta={est} large={large} id={id} revision={revision} tracking={tracking} mainRef={mainRef} />
}, (a, b) =>
  a.large === b.large
  && a.id === b.id
  && sameEta(a.eta, b.eta),
)

function StepLineBody({
  q,
  tasks,
  usualMap,
  live,
  archived,
  guest,
  large,
  now,
  etaNow,
}: {
  q: Quest
  tasks: Task[]
  usualMap?: Usual
  live?: boolean
  archived?: boolean
  guest?: boolean
  large?: boolean
  now: number
  etaNow?: number
}) {
  const noteId = useId()
  const list = steps(q, tasks, now)
  const questEta = eta(q, tasks, usualMap, {
    now: etaNow ?? now,
    guest,
    live: live ?? usualMap?.live,
    archived,
  })

  return <div className="stepline-wrap" data-large={large || undefined} data-guest={guest || undefined}>
    <ol className="stepline" data-way="" data-steps={list.length} aria-label="Quest steps">
      {list.map((s, i) => {
        const isCurrent = s.state === "now" || s.state === "stuck"
        const showMs = !guest && s.ms !== undefined && (s.state === "done" || isCurrent)
        return <li
          key={s.step}
          className="step"
          data-step={s.step}
          data-step-state={s.state}
          aria-current={isCurrent ? "step" : undefined}
          aria-describedby={isCurrent && questEta ? noteId : undefined}
        >
          <span className="step-head">
            <StepMark step={s.step} state={s.state} first={i === 0} />
          </span>
          <span className="step-label">{s.label}</span>
          {showMs && <small className="step-time">{span(s.ms!)}</small>}
        </li>
      })}
    </ol>
    {questEta && <EtaLine id={noteId} eta={questEta} large={large} />}
  </div>
}

function StepLineLive({
  q,
  tasks,
  usualMap,
  live,
  archived,
  large,
}: {
  q: Quest
  tasks: Task[]
  usualMap?: Usual
  live?: boolean
  archived?: boolean
  large?: boolean
}) {
  const now = useNow()
  const etaNow = useSlowClock()
  return <StepLineBody q={q} tasks={tasks} usualMap={usualMap} live={live} archived={archived} large={large} now={now} etaNow={etaNow} />
}

/** Plan, Build, Check, Angel, Live as one ordered list. Guests see the steps without times. */
export const StepLine = memo(function StepLine({
  q,
  tasks,
  usualMap,
  live,
  archived,
  guest,
  large,
  now,
}: {
  q: Quest
  tasks: Task[]
  usualMap?: Usual
  live?: boolean
  archived?: boolean
  guest?: boolean
  large?: boolean
  now?: number
}) {
  if (now === undefined && !guest && !over(q)) {
    return <StepLineLive q={q} tasks={tasks} usualMap={usualMap} live={live} archived={archived} large={large} />
  }
  return <StepLineBody q={q} tasks={tasks} usualMap={usualMap} live={live} archived={archived} guest={guest} large={large} now={now ?? q.ended ?? q.at} />
})

/** The single main action button from say().act, with "Other models" for a model choice. */
export function MainButton({
  q,
  status,
  tell,
  canAct,
}: {
  q: Quest
  status: Status
  tell: (what: string, text?: string) => boolean
  canAct: boolean
}) {
  if (!canAct) return null

  if (q.wants && !over(q)) {
    const act = status.act
    return <div className="main-act" data-needs={status.needs || undefined}>
      {act && <Button kind="you"
        type="button"
        className="go main-btn"
        data-main-button=""
        onClick={() => tell(act.what, act.text)}
      >
        {act.label}
      </Button>}
      <LimitModels q={q} hasMain={!!act} />
    </div>
  }

  if (!status.act) return null
  const act = status.act
  return <div className="main-act" data-needs={status.needs || undefined}>
    <Button kind={status.needs ? "you" : "quiet"}
      type="button"
      className={status.needs ? "go main-btn" : "main-btn"}
      data-main-button=""
      onClick={() => tell(act.what, act.text)}
    >
      {act.label}
    </Button>
  </div>
}
