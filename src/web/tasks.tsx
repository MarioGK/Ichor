/** Tasks as a plain-language checklist: shape mark, what it is for, who does it, state, result, in-Ichor agent/changes links, and raw details under Details. */
import { memo, useEffect, useRef, useState } from "react"
import { taskSay } from "../status.ts"
import type { Project, Quest, Role, Run, Task } from "../types.ts"
import { questCiteAttr } from "./cite.tsx"
import { ChangeCount } from "./diff-lazy.tsx"
import { useProject } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { agentHref, changesHref, type PlaceFn, type PlaceScope } from "./places.ts"
import { taskModel } from "./promises.tsx"
import { ScoutNote } from "./report-body.tsx"
import { TaskProofLine } from "./proof.tsx"
import { TaskRule } from "./teach/why.tsx"
import { Icon, span, useNow } from "./ui.tsx"
import { formatModel, RoleIcon } from "./way.tsx"

export type TaskVisualState = "done" | "running" | "checking" | "waiting" | "stuck" | "stopped"

export type TaskChangeCount = {
  files: number
  added: number
  removed: number
}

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

// --- Lazy, concurrency-bounded per-task change count loader (loads only when a task row enters the viewport) ---

const countCache = new Map<string, TaskChangeCount>()
const countQueue: (() => void)[] = []
let countInFlight = 0
const MAX_CONCURRENT_COUNTS = 2

function withCountSlot<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const run = () => {
      countInFlight++
      fn().then(resolve, reject).finally(() => {
        countInFlight--
        const next = countQueue.shift()
        if (next) next()
      })
    }
    if (countInFlight < MAX_CONCURRENT_COUNTS) run()
    else countQueue.push(run)
  })
}

async function fetchTaskCount(questId: string, taskN: number, signal?: AbortSignal): Promise<TaskChangeCount | undefined> {
  const url = `/changes/${encodeURIComponent(questId)}/task-${taskN}`
  const res = await fetch(url, { signal, credentials: "same-origin", cache: "no-store" })
  if (!res.ok) return undefined
  const data = await res.json() as { total?: number; added?: number; removed?: number }
  if (typeof data.added !== "number" || typeof data.removed !== "number") return undefined
  return { files: typeof data.total === "number" ? data.total : 0, added: data.added, removed: data.removed }
}

/** Distinct forged icon per state (never colour alone). */
function TaskMark({ state }: { state: TaskVisualState }) {
  const name =
    state === "done" ? "check"
      : state === "running" ? "now"
      : state === "checking" ? "shield"
      : state === "stuck" ? "alert"
      : state === "stopped" ? "stop"
      : "empty"
  return <span className="task-mark" data-task={state} aria-hidden="true">
    <Icon name={name} size={18} />
  </span>
}

export type TaskListProps = {
  q: Quest
  project?: Pick<Project, "id" | "teach">
  tasks: Task[]
  citeDisabled?: boolean
  now?: number
  scope?: PlaceScope
  place?: PlaceFn
  openDetails?: ReadonlySet<string>
  onToggleDetails?: (taskId: string, open: boolean) => void
  flashedTaskId?: string
  /** Preloaded change counts keyed by task number (for SSR and tests). */
  taskCounts?: Readonly<Record<number, TaskChangeCount>>
  /** Custom lazy count loader (called only when a task row enters view). Pass `null` to disable fetching. */
  loadTaskCount?: ((questId: string, taskN: number, signal?: AbortSignal) => Promise<TaskChangeCount | undefined>) | null
}

function TaskRow({
  q,
  project,
  t,
  tasks,
  citeDisabled,
  now,
  scope,
  place,
  isOpen,
  onToggleDetails,
  flashed,
  preloadedCount,
  loadTaskCount,
}: {
  q: Quest
  project?: Pick<Project, "id" | "teach">
  t: Task
  tasks: Task[]
  citeDisabled?: boolean
  now?: number
  scope?: PlaceScope
  place?: PlaceFn
  isOpen: boolean
  onToggleDetails?: (taskId: string, open: boolean) => void
  flashed: boolean
  preloadedCount?: TaskChangeCount
  loadTaskCount?: ((questId: string, taskN: number, signal?: AbortSignal) => Promise<TaskChangeCount | undefined>) | null
}) {
  const delivered = q.state === "delivered"
  const stopped = q.state === "stopped"
  const ts = taskSay(t, q, tasks)
  const st = taskVisualState(t, q)
  const role: Role = t.role ?? "builder"
  const activeRun = !delivered && !stopped
    ? (t.check && !t.check.ended ? t.check : t.state === "running" ? t.run : undefined)
    : undefined
  const model = taskModel(t)

  const hasChangesLink = !!(scope && (t.commit || t.run?.branch))
  const isWorkingOpen = !!(scope && !delivered && !stopped && t.state === "running" && t.run && !t.run.ended && t.run.branch)
  const hasBuilderLink = !!(scope && t.run?.thread)
  const hasCheckLink = !!(scope && t.check?.thread)
  const hasAnyLink = hasBuilderLink || hasCheckLink || hasChangesLink || isWorkingOpen

  const cacheKey = `${q.id}:${t.n}:${t.commit ?? ""}:${t.run?.branch ?? ""}`
  const [loadedCount, setLoadedCount] = useState<TaskChangeCount | undefined>(() =>
    preloadedCount ?? countCache.get(cacheKey),
  )
  const rowRef = useRef<HTMLLIElement>(null)

  useEffect(() => {
    if (preloadedCount !== undefined) {
      setLoadedCount(preloadedCount)
      return
    }
    const cached = countCache.get(cacheKey)
    if (cached) {
      setLoadedCount(cached)
      return
    }
    if (!hasChangesLink || loadTaskCount === null) return
    if (typeof IntersectionObserver === "undefined") return
    const el = rowRef.current
    if (!el) return

    let ac: AbortController | undefined
    let started = false
    const loader = loadTaskCount ?? fetchTaskCount

    const io = new IntersectionObserver(
      entries => {
        if (started || !entries.some(e => e.isIntersecting)) return
        started = true
        io.disconnect()
        ac = new AbortController()
        void withCountSlot(() => loader(q.id, t.n, ac!.signal))
          .then(res => {
            if (!ac?.signal.aborted && res) {
              countCache.set(cacheKey, res)
              setLoadedCount(res)
            }
          })
          .catch(() => {})
      },
      { rootMargin: "80px 0px" },
    )
    io.observe(el)
    return () => {
      io.disconnect()
      ac?.abort()
    }
  }, [cacheKey, preloadedCount, hasChangesLink, loadTaskCount, q.id, t.n])

  const count = preloadedCount ?? loadedCount
  const [localOpen, setLocalOpen] = useState(false)
  const detailsOpen = onToggleDetails ? isOpen : isOpen || localOpen
  const taskCite = questCiteAttr(q, { task: t, disabled: citeDisabled })

  return <li
    ref={rowRef}
    className="task-row"
    data-n={t.n}
    data-task-id={t.id}
    data-target={`task:${t.id}`}
    data-task={st}
    data-flash={flashed || undefined}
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
          <RoleIcon role={role} size={14} />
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

      <TaskProofLine q={q} task={t} citeDisabled={citeDisabled} />

      {hasAnyLink && scope && (
        <div className="task-links">
          {hasBuilderLink && (
            <a className="task-link" href={agentHref(scope, q.id, t.run!.thread)} aria-label={`Open ${ts.who.toLowerCase()} of task ${t.n}`}>
              Open
            </a>
          )}
          {hasCheckLink && (
            <a className="task-link" href={agentHref(scope, q.id, t.check!.thread)} aria-label={`Open the check of task ${t.n}`}>
              Open the check
            </a>
          )}
          {hasChangesLink && (
            <a className="task-link task-link-changes" href={changesHref(scope, q.id, `task-${t.n}`)}>
              <span>Changes</span>
              {count && <ChangeCount added={count.added} removed={count.removed} />}
            </a>
          )}
          {isWorkingOpen && (
            <a className="task-link task-link-open" href={changesHref(scope, q.id, `open-${t.n}`)}>
              Not saved yet
            </a>
          )}
        </div>
      )}

      <details
        className="task-details"
        open={detailsOpen || undefined}
        onToggle={e => {
          const next = e.currentTarget.open
          if (!onToggleDetails) setLocalOpen(next)
          else if (next !== isOpen) onToggleDetails(t.id, next)
        }}
      >
        <summary><Icon name="down" size={14} />Details</summary>
        <div className="task-details-body">
          <div className="task-raw-block">
            <span className="qp-kicker">Title</span>
            <p className="task-raw-title">{t.title}</p>
          </div>

          {t.brief && <div className="task-raw-block">
            <span className="qp-kicker">Brief</span>
            <Markdown text={t.brief} place={place} />
          </div>}

          {t.done_means && <div className="task-raw-block">
            <span className="qp-kicker">Done means</span>
            <Markdown text={t.done_means} place={place} />
          </div>}

          <TaskRule t={t} project={project} />

          <dl className="task-raw-facts">
            {t.tries > 0 && <div><dt>Tries</dt><dd>{t.tries}</dd></div>}
            {model && <div><dt>Model</dt><dd><code title={model}>{formatModel(model)}</code></dd></div>}
            {t.run?.server && <div><dt>Server</dt><dd>{t.run.server}</dd></div>}
            {t.run && <div><dt>Time</dt><dd><TaskElapsed run={t.run} now={now} /></dd></div>}
            {t.run?.branch && <div><dt>Branch</dt><dd><code>{t.run.branch}</code></dd></div>}
            {t.commit && <div><dt>Commit</dt><dd>{scope ? <a className="task-commit-link" href={changesHref(scope, q.id, `commit-${t.commit}`)}><code>{t.commit}</code></a> : <code>{t.commit}</code>}</dd></div>}
            {t.after.length > 0 && <div><dt>After</dt><dd>{t.after.map(n => `#${n}`).join(", ")}</dd></div>}
            {!!t.held?.length && <div><dt>Held for file</dt><dd>{t.held.map(h => `#${h.n} (${h.file})`).join(", ")}</dd></div>}
          </dl>

          {t.check && <dl className="task-raw-facts task-raw-check">
            <div><dt>Check server</dt><dd>{t.check.server}</dd></div>
            <div><dt>Check time</dt><dd><TaskElapsed run={t.check} now={now} /></dd></div>
            {t.check.model && <div><dt>Check model</dt><dd><code title={t.check.model}>{formatModel(t.check.model)}</code></dd></div>}
            {t.check.branch && <div><dt>Check branch</dt><dd><code>{t.check.branch}</code></dd></div>}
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
            <Markdown text={t.why} place={place} />
          </div>}

          {!!t.tried?.length && <div className="task-raw-block">
            <span className="qp-kicker">Tries and raw reasons</span>
            <ol className="task-tried-list">
              {t.tried.map((item, i) => <li key={i}><Markdown text={item} place={place} /></li>)}
            </ol>
          </div>}

          {(t.summary || (detailsOpen && t.summaryRef)) && <div className="task-raw-block qp-task-result">
            <span className="qp-kicker">Note for the next one</span>
            <ScoutNote task={t} place={place} />
          </div>}
        </div>
      </details>
    </div>
  </li>
}

export const TaskList = memo(function TaskList({
  q,
  project,
  tasks,
  citeDisabled,
  now,
  scope,
  place,
  openDetails,
  onToggleDetails,
  flashedTaskId,
  taskCounts,
  loadTaskCount,
}: TaskListProps) {
  const liveProject = useProject(project ? undefined : q.project)
  if (!tasks.length) return null
  const current = project ?? liveProject

  return <ol className="task-list" aria-label="Tasks">
    {tasks.map(t => (
      <TaskRow
        key={t.id}
        q={q}
        project={current}
        t={t}
        tasks={tasks}
        citeDisabled={citeDisabled}
        now={now}
        scope={scope}
        place={place}
        isOpen={!!openDetails?.has(t.id)}
        onToggleDetails={onToggleDetails}
        flashed={flashedTaskId === t.id}
        preloadedCount={taskCounts?.[t.n]}
        loadTaskCount={loadTaskCount}
      />
    ))}
  </ol>
})
