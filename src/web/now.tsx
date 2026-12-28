/** Shared plain-status pieces for quest cards, sheets and the quest page: NowNext, EtaLine, StepLine, MainButton. */
import { memo, useId } from "react"
import { eta, steps, type QuestStep, type Status, type Usual } from "../status.ts"
import type { Quest, Task } from "../types.ts"
import { etaSeenRef } from "./eta-seen.ts"
import { formatEtaRevision, type QuestEtaWithWatch } from "./eta-time.ts"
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

/** Honest time estimate from status.ts eta(): whole quest first, step below, revision and longer reason with sign + colour. Never aria-live. */
export const EtaLine = memo(function EtaLine({
  eta: est,
  large,
  id,
}: {
  eta?: QuestEtaWithWatch
  large?: boolean
  id?: string
}) {
  if (!est) return null
  const seenRef = etaSeenRef(est.presentation?.quest, "full", est.text)
  const revision = formatEtaRevision(est.revision, est.longer)
  return <div
    id={id}
    className="eta-line"
    data-large={large || undefined}
    data-known={est.known ? "true" : "false"}
    data-longer={est.longer ? "true" : undefined}
  >
    <p className="eta-line-main" ref={seenRef}>{est.text}</p>
    {est.stepText && <p className="eta-line-step">{est.stepText}</p>}
    {revision && <p
      className="eta-line-revision"
      data-delta={revision.deltaMinutes === 0 ? "0" : revision.deltaMinutes > 0 ? "up" : "down"}
    >{revision.text}</p>}
    {est.longer && <p className="eta-line-longer">
      <span className="eta-line-mark" aria-hidden="true">!</span>
      <span>{est.longer}</span>
    </p>}
  </div>
}, (a, b) =>
  a.large === b.large
  && a.id === b.id
  && a.eta?.known === b.eta?.known
  && a.eta?.text === b.eta?.text
  && a.eta?.presentation?.quest === b.eta?.presentation?.quest
  && a.eta?.stepText === b.eta?.stepText
  && a.eta?.longer === b.eta?.longer
  && a.eta?.blockerN === b.eta?.blockerN
  && a.eta?.revision?.fromAt === b.eta?.revision?.fromAt
  && a.eta?.revision?.toAt === b.eta?.revision?.toAt
  && a.eta?.revision?.reason === b.eta?.revision?.reason,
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
