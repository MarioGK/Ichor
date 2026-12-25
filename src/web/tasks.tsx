/** Tasks as a plain-language checklist: shape mark, what it is for, who does it, state, result, and everything raw under Details. */
import { memo } from "react"
import { taskSay } from "../status.ts"
import type { Quest, Role, Room, Run, Task } from "../types.ts"
import { questCiteAttr } from "./cite.tsx"
import { Markdown } from "./markdown.tsx"
import { taskModel } from "./promises.tsx"
import { TaskProofLine } from "./proof.tsx"
import { Thread } from "./quest.tsx"
import { Icon, safeLink, span, useNow } from "./ui.tsx"
import { formatModel, RoleIcon } from "./way.tsx"

export type TaskVisualState = "done" | "running" | "checking" | "waiting" | "stuck" | "stopped"

export function taskVisualState(t: Task, q: Quest): TaskVisualState {
  if (q.state === "delivered") return "done"
  if (q.state === "stopped") return "stopped"
  if (t.proofs?.some(p => p.state === "runs")) return "checking"
  if (t.state === "done") return "done"
  if (t.check && !t.check.ended) return "checking"
  if (t.state === "running") return "running"
  if (t.state === "stuck") return "stuck"
  return "waiting"
}

function TaskElapsedLive({ run }: { run: Run }) {
  const now = useNow()
  return <>{span(Math.max(0, (run.ended ?? now) - run.started))}</>
}

function TaskElapsed({ run, now }: { run: Run; now?: number }) {
  if (run.ended !== undefined) return <>{span(Math.max(0, run.ended - run.started))}</>
  if (now !== undefined) return <>{span(Math.max(0, now - run.started))}</>
  return <TaskElapsedLive run={run} />
}

/** Distinct geometric mark per state (never colour alone), in Blood geometry. */
function TaskMark({ state }: { state: TaskVisualState }) {
  return <span className="task-mark" data-task={state} aria-hidden="true">
    <svg width="18" height="18" viewBox="0 0 18 18">
      {state === "done" && <>
        <path className="tm-shape" d="M9 1.5L16.5 9 9 16.5 1.5 9z" />
        <path className="tm-glyph" d="M5.6 9.2l2.2 2.2 4.6-4.8" />
      </>}
      {state === "running" && <>
        <path className="tm-shape" d="M9 1.5L16.5 9 9 16.5 1.5 9z" />
        <path className="tm-core" d="M9 5.5L12.5 9 9 12.5 5.5 9z" />
      </>}
      {state === "checking" && <>
        <path className="tm-shape" d="M9 1.8l6.2 2.7v4.4c0 3.4-2.4 5.8-6.2 7.2-3.8-1.4-6.2-3.8-6.2-7.2V4.5z" />
        <path className="tm-glyph" d="M6.4 9l1.8 1.8 3.5-3.6" />
      </>}
      {state === "stuck" && <>
        <path className="tm-shape" d="M9 1.5L15.2 4.8v8.4L9 16.5 2.8 13.2V4.8z" />
        <path className="tm-glyph" d="M9 5.4v4.2 M9 11.8v1" />
      </>}
      {state === "stopped" && <path className="tm-shape" d="M4 4h10v10H4z" />}
      {state === "waiting" && <path className="tm-shape" d="M9 2.5L15.5 9 9 15.5 2.5 9z" />}
    </svg>
  </span>
}

export type TaskListProps = {
  q: Quest
  tasks: Task[]
  room?: Pick<Room, "id">
  citeDisabled?: boolean
  now?: number
  openDetails?: ReadonlySet<string>
  onToggleDetails?: (taskId: string, open: boolean) => void
  flashedTaskId?: string
}

export const TaskList = memo(function TaskList({
  q,
  tasks,
  room,
  citeDisabled,
  now,
  openDetails,
  onToggleDetails,
  flashedTaskId,
}: TaskListProps) {
  if (!tasks.length) return null
  const delivered = q.state === "delivered"
  const stopped = q.state === "stopped"

  return <ol className="task-list" aria-label="Tasks">
    {tasks.map(t => {
      const ts = taskSay(t, q, tasks)
      const st = taskVisualState(t, q)
      const role: Role = t.role ?? "builder"
      const activeRun = !delivered && !stopped
        ? (t.check && !t.check.ended ? t.check : t.state === "running" ? t.run : undefined)
        : undefined
      const model = taskModel(t)
      const isOpen = !!openDetails?.has(t.id)
      const hasCheckLink = !!t.check && !!safeLink(t.check.link)
      const hasBuilderLink = !!t.run && !!safeLink(t.run.link)

      const taskCite = questCiteAttr(q, { room, task: t, disabled: citeDisabled })

      return <li
        key={t.id}
        className="task-row"
        data-n={t.n}
        data-task-id={t.id}
        data-target={`task:${t.id}`}
        data-task={st}
        data-flash={flashedTaskId === t.id || undefined}
        {...taskCite}
      >
        <div className="task-lead">
          <TaskMark state={st} />
        </div>
        <div className="task-main">
          <p className="task-title">
            <span className="task-num">{t.n}.</span> {ts.title}
          </p>
          <p className="task-meta">
            <span className="task-who">
              <RoleIcon role={role} size={13} />
              <span>{ts.who}</span>
            </span>
            <span className="task-state" data-task={st}>{ts.word}</span>
            {activeRun && <span className="task-time"><TaskElapsed run={activeRun} now={now} /></span>}
          </p>

          {(delivered || t.state === "done") && ts.result && (
            <p className="task-result">{ts.result}</p>
          )}
          {ts.waits && (
            <p className="task-waits">{ts.waits}</p>
          )}
          {ts.again && (
            <p className="task-again">{ts.again}</p>
          )}

          <TaskProofLine q={q} task={t} room={room} citeDisabled={citeDisabled} />

          <details
            className="task-details"
            open={isOpen || undefined}
            onToggle={e => {
              const next = e.currentTarget.open
              if (next !== isOpen) onToggleDetails?.(t.id, next)
            }}
          >
            <summary><Icon name="down" size={13} />Details</summary>
            <div className="task-details-body">
              <div className="task-raw-block">
                <span className="qp-kicker">Title</span>
                <p className="task-raw-title">{t.title}</p>
              </div>

              {t.brief && <div className="task-raw-block">
                <span className="qp-kicker">Brief</span>
                <Markdown text={t.brief} />
              </div>}

              {t.done_means && <div className="task-raw-block">
                <span className="qp-kicker">Done means</span>
                <Markdown text={t.done_means} />
              </div>}

              <dl className="task-raw-facts">
                {t.tries > 0 && <div><dt>Tries</dt><dd>{t.tries}</dd></div>}
                {model && <div><dt>Model</dt><dd><code title={model}>{formatModel(model)}</code></dd></div>}
                {t.run?.server && <div><dt>Server</dt><dd>{t.run.server}</dd></div>}
                {t.run && <div><dt>Time</dt><dd><TaskElapsed run={t.run} now={now} /></dd></div>}
                {t.run?.branch && <div><dt>Branch</dt><dd><code>{t.run.branch}</code></dd></div>}
                {t.commit && <div><dt>Commit</dt><dd><code>{t.commit}</code></dd></div>}
                {t.after.length > 0 && <div><dt>After</dt><dd>{t.after.map(n => `#${n}`).join(", ")}</dd></div>}
                {!!t.held?.length && <div><dt>Held for file</dt><dd>{t.held.map(h => `#${h.n} (${h.file})`).join(", ")}</dd></div>}
                {hasBuilderLink && <div><dt>Builder thread</dt><dd><Thread run={t.run!} /></dd></div>}
              </dl>

              {t.check && <dl className="task-raw-facts task-raw-check">
                <div><dt>Check server</dt><dd>{t.check.server}</dd></div>
                <div><dt>Check time</dt><dd><TaskElapsed run={t.check} now={now} /></dd></div>
                {t.check.model && <div><dt>Check model</dt><dd><code title={t.check.model}>{formatModel(t.check.model)}</code></dd></div>}
                {t.check.branch && <div><dt>Check branch</dt><dd><code>{t.check.branch}</code></dd></div>}
                {hasCheckLink && <div><dt>Check thread</dt><dd><Thread run={t.check} /></dd></div>}
              </dl>}

              {!!t.files?.length && <div className="task-raw-block">
                <span className="qp-kicker">Files</span>
                <ul className="task-raw-files">
                  {t.files.map((f, i) => <li key={i}><code>{f}</code></li>)}
                </ul>
              </div>}

              {t.checked && <div className="task-raw-block">
                <span className="qp-kicker">Helper&apos;s note</span>
                <p className="task-helper-note">{t.checked}</p>
              </div>}

              {t.why && <div className="task-raw-block why">
                <span className="qp-kicker">Raw reason</span>
                <Markdown text={t.why} />
              </div>}

              {!!t.tried?.length && <div className="task-raw-block">
                <span className="qp-kicker">Tries and raw reasons</span>
                <ol className="task-tried-list">
                  {t.tried.map((item, i) => <li key={i}><Markdown text={item} /></li>)}
                </ol>
              </div>}

              {t.summary && <div className="task-raw-block qp-task-result">
                <span className="qp-kicker">Note for the next one</span>
                <Markdown text={t.summary} />
              </div>}
            </div>
          </details>
        </div>
      </li>
    })}
  </ol>
})
