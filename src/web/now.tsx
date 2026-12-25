/** Shared plain-status pieces for quest cards and the quest page: NowNext, StepLine, MainButton. */
import { memo, useId } from "react"
import { steps, usualWords, type QuestStep, type Status, type Usual } from "../status.ts"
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
  const name = state === "done" ? "check" : state === "now" ? "now" : state === "stuck" ? "alert" : "empty"
  return <span
    className="step-mark"
    data-step-state={state}
    data-way-start={step === "plan" ? "" : undefined}
    data-goal={step === "live" ? "" : undefined}
    aria-hidden="true"
  >
    <Icon name={name} size={18} />
  </span>
}

function StepLineBody({
  q,
  tasks,
  usualMap,
  guest,
  large,
  now,
}: {
  q: Quest
  tasks: Task[]
  usualMap?: Usual
  guest?: boolean
  large?: boolean
  now: number
}) {
  const noteId = useId()
  const list = steps(q, tasks, now)
  const current = list.find(s => s.state === "now" || s.state === "stuck")
  const usualText = !guest && current ? usualWords(usualMap?.[current.step]) : undefined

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
          aria-describedby={isCurrent && usualText ? noteId : undefined}
        >
          <span className="step-head">
            <StepMark step={s.step} state={s.state} />
          </span>
          <span className="step-label">{s.label}</span>
          {showMs && <small className="step-time">{span(s.ms!)}</small>}
        </li>
      })}
    </ol>
    {usualText && current && <p id={noteId} className="stepline-usual">
      <span>{current.label}:</span> {usualText}
    </p>}
  </div>
}

function StepLineLive({
  q,
  tasks,
  usualMap,
  large,
}: {
  q: Quest
  tasks: Task[]
  usualMap?: Usual
  large?: boolean
}) {
  const now = useNow()
  return <StepLineBody q={q} tasks={tasks} usualMap={usualMap} large={large} now={now} />
}

/** Plan, Build, Check, Judge, Live as one ordered list. Guests see the steps without times. */
export const StepLine = memo(function StepLine({
  q,
  tasks,
  usualMap,
  guest,
  large,
  now,
}: {
  q: Quest
  tasks: Task[]
  usualMap?: Usual
  guest?: boolean
  large?: boolean
  now?: number
}) {
  if (now === undefined && !guest && !over(q)) {
    return <StepLineLive q={q} tasks={tasks} usualMap={usualMap} large={large} />
  }
  return <StepLineBody q={q} tasks={tasks} usualMap={usualMap} guest={guest} large={large} now={now ?? q.ended ?? q.at} />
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
        <summary><Icon name="down" size={14} />Other models</summary>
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
