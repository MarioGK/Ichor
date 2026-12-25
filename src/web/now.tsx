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

function StepMark({ step, state, first }: { step: QuestStep["step"]; state: QuestStep["state"]; first?: boolean }) {
  return <span
    className="step-mark"
    data-step-state={state}
    data-way-start={first ? "" : undefined}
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
  const usualText = !guest && !q.small && current ? usualWords(usualMap?.[current.step]) : undefined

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
          aria-describedby={isCurrent && usualText ? noteId : undefined}
        >
          <span className="step-head">
            <StepMark step={s.step} state={s.state} first={i === 0} />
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
