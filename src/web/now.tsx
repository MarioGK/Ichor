/** Shared plain-status pieces for quest cards, sheets and the quest page: NowNext, EtaLine, StepLine, MainButton. */
import { memo, useId } from "react"
import { eta, steps, type QuestEta, type QuestStep, type Status, type Usual } from "../status.ts"
import type { Quest, Task } from "../types.ts"
import { shortModel } from "./promises.tsx"
import { clock, Icon, over, span, useNow } from "./ui.tsx"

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

function StepMark({ step, state }: { step: QuestStep["step"]; state: QuestStep["state"] }) {
  return <span
    className="step-mark"
    data-step-state={state}
    data-way-start={step === "plan" ? "" : undefined}
    data-goal={step === "live" ? "" : undefined}
    aria-hidden="true"
  >
    <svg width="18" height="18" viewBox="0 0 18 18">
      {state === "done" && <>
        <path className="step-shape" d="M9 1.5L16.5 9 9 16.5 1.5 9z" />
        <path className="step-glyph" d="M5.6 9.2l2.2 2.2 4.6-4.8" />
      </>}
      {state === "now" && <>
        <path className="step-shape" d="M9 1.5L16.5 9 9 16.5 1.5 9z" />
        <path className="step-core" d="M9 5.5L12.5 9 9 12.5 5.5 9z" />
      </>}
      {state === "stuck" && <>
        <path className="step-shape" d="M9 1.5L15.2 4.8v8.4L9 16.5 2.8 13.2V4.8z" />
        <path className="step-glyph" d="M9 5.4v4.2 M9 11.8v1" />
      </>}
      {state === "later" && <path className="step-shape" d="M9 2.5L15.5 9 9 15.5 2.5 9z" />}
    </svg>
  </span>
}

/** Honest time estimate from status.ts eta(): whole quest first, step below, longer reason with sign + colour. Never aria-live. */
export const EtaLine = memo(function EtaLine({
  eta: est,
  large,
  id,
}: {
  eta?: QuestEta
  large?: boolean
  id?: string
}) {
  if (!est) return null
  return <div
    id={id}
    className="eta-line"
    data-large={large || undefined}
    data-known={est.known ? "true" : "false"}
    data-longer={est.longer ? "true" : undefined}
  >
    <p className="eta-line-main">{est.text}</p>
    {est.stepText && <p className="eta-line-step">{est.stepText}</p>}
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
  && a.eta?.stepText === b.eta?.stepText
  && a.eta?.longer === b.eta?.longer,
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
}: {
  q: Quest
  tasks: Task[]
  usualMap?: Usual
  live?: boolean
  archived?: boolean
  guest?: boolean
  large?: boolean
  now: number
}) {
  const noteId = useId()
  const list = steps(q, tasks, now)
  const questEta = eta(q, tasks, usualMap, {
    now,
    guest,
    live: live ?? usualMap?.live,
    archived,
  })

  return <div className="stepline-wrap" data-large={large || undefined} data-guest={guest || undefined}>
    <ol className="stepline" data-way="" aria-label="Quest steps">
      {list.map(s => {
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
            <StepMark step={s.step} state={s.state} />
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
  return <StepLineBody q={q} tasks={tasks} usualMap={usualMap} live={live} archived={archived} large={large} now={now} />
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
    const others = q.wants.models.filter(m => !act || m.model !== act.text)
    if (!act && !others.length) return null
    return <div className="main-act" data-needs={status.needs || undefined}>
      {act && <button
        type="button"
        className="go main-btn"
        data-main-button=""
        onClick={() => tell(act.what, act.text)}
      >
        {act.label}
      </button>}
      {others.length > 0 && <details className="other-models" open={!act || undefined}>
        <summary><Icon name="down" size={13} />Other models</summary>
        <div className="other-models-list">
          {others.map(m => {
            const limited = m.until !== undefined
            const until = limited ? clock(m.until!) : undefined
            return <button
              key={m.model}
              type="button"
              className="other-model-pick"
              disabled={limited}
              title={limited ? `${m.model} — at its limit until ${until}` : m.model}
              onClick={() => tell("model", m.model)}
            >
              <span className="other-model-name">{shortModel(m.model)}</span>
              {limited && <small className="other-model-until">at limit until {until}</small>}
            </button>
          })}
        </div>
      </details>}
    </div>
  }

  if (!status.act) return null
  const act = status.act
  return <div className="main-act" data-needs={status.needs || undefined}>
    <button
      type="button"
      className={status.needs ? "go main-btn" : "main-btn"}
      data-main-button=""
      onClick={() => tell(act.what, act.text)}
    >
      {act.label}
    </button>
  </div>
}
