/** The way of a quest's tasks: blood fills from start to delivery, parallel tasks stand side by side, and every task opens inline. */
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { Quest, Role, Run, Task } from "../types.ts"
import { Markdown } from "./markdown.tsx"
import { TaskCheck, taskModel } from "./promises.tsx"
import { busy, Icon, safeLink, span, useNow } from "./ui.tsx"

export const roleNames: Record<Role, string> = { scout: "Scout", builder: "Builder", tester: "Tester", repair: "Repair" }
const roleShort: Record<Role, string> = { scout: "Scout", builder: "Build", tester: "Test", repair: "Repair" }
const rolePaths: Record<Role, string> = {
  scout: "M1.5 8s2.6-4 6.5-4 6.5 4 6.5 4-2.6 4-6.5 4S1.5 8 1.5 8z M8 6.3a1.7 1.7 0 100 3.4 1.7 1.7 0 000-3.4z",
  builder: "M3 13l4.2-4.2 M6.2 4.5l3.3-2 4 4-2 3.3-5.3-5.3z",
  tester: "M8 1.5l5.5 2.4v4.2c0 3.1-2.2 5.2-5.5 6.4-3.3-1.2-5.5-3.3-5.5-6.4V3.9z M5.7 8l1.6 1.6 3.2-3.4",
  repair: "M11.6 2.4a3.2 3.2 0 00-4 4.1L2.6 11.5l1.9 1.9 5-5a3.2 3.2 0 004.1-4l-1.9 1.9-2-2z",
}

export const RoleIcon = ({ role, size = 13 }: { role: Role; size?: number }) =>
  <svg className="role-icon" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d={rolePaths[role]} /></svg>

export function formatModel(model?: string) {
  if (!model) return ""
  const slash = model.indexOf("/")
  const clean = slash >= 0 ? model.slice(slash + 1) : model
  const colon = clean.lastIndexOf(":")
  return colon > 0 ? `${clean.slice(0, colon)} (${clean.slice(colon + 1)})` : clean
}

function RunTime({ run }: { run: Run }) {
  const now = useNow()
  return <>{span((run.ended ?? now) - run.started)}</>
}

export const taskStateWord = (t: Task, delivered: boolean) => {
  if (delivered || t.state === "done") return "done"
  if (t.check && !t.check.ended) return "being checked"
  if (t.state === "running") return "at work"
  if (t.state === "stuck") return "stuck"
  return t.after.length ? `waiting for ${t.after.join(", ")}` : "waiting"
}

const emptyWords: Record<Quest["state"], string> = {
  posted: "No plan yet",
  planning: "Planning the way",
  asking: "Plan ready",
  working: "At work",
  judging: "Trial by the Judge",
  "push?": "Ready to push",
  pushing: "Pushing to main",
  going: "Going live",
  delivered: "Delivered",
  stuck: "Stuck",
  paused: "Paused",
  stopped: "Stopped",
}

type Flow = "done" | "running" | "stuck" | undefined
type Line = { key: string; d: string; flow: Flow; lit?: boolean }

function computeStages(tasks: Task[]): Task[][] {
  const deep = new Map<number, number>()
  const byN = new Map(tasks.map(t => [t.n, t]))
  const depth = (t: Task, seen: number[] = []): number => {
    const old = deep.get(t.n)
    if (old !== undefined) return old
    const d = Math.max(0, ...t.after.filter(n => !seen.includes(n)).map(n => {
      const prev = byN.get(n)
      return prev ? depth(prev, [...seen, t.n]) + 1 : 0
    }))
    deep.set(t.n, d)
    return d
  }
  const cols: Task[][] = []
  for (const t of tasks) (cols[depth(t)] ??= []).push(t)
  return cols.filter(Boolean).map(c => c.sort((a, b) => a.n - b.n))
}

export const Way = memo(function Way({ tasks, state, compact, guest, large }: { tasks: Task[]; state: Quest["state"]; compact?: boolean; guest?: boolean; large?: boolean }) {
  const delivered = state === "delivered"
  const goalState = delivered ? "done" : state === "judging" || state === "pushing" || state === "push?" || state === "going" ? "running" : state === "stuck" ? "stuck" : "waiting"
  const emptyFlow: Flow = delivered ? "done" : busy({ state } as Quest) || state === "push?" ? "running" : state === "stuck" ? "stuck" : undefined

  const wrapRef = useRef<HTMLDivElement>(null)
  const graphRef = useRef<HTMLDivElement>(null)
  const btnRefs = useRef(new Map<number, HTMLButtonElement>())
  const panelId = useId()

  const [width, setWidth] = useState(0)
  const [pinned, setPinned] = useState<number | null>(null)
  const [hovered, setHovered] = useState<number | null>(null)
  const [focused, setFocused] = useState<number | null>(null)
  const [dismissed, setDismissed] = useState<number | null>(null)
  const [fullResult, setFullResult] = useState(false)
  const [box, setBox] = useState<{ w: number; h: number; lines: Line[] }>({ w: 0, h: 0, lines: [] })
  const prevBoxRef = useRef<{ w: number; h: number; sig: string }>({ w: 0, h: 0, sig: "" })

  const stages = useMemo(() => computeStages(tasks), [tasks])
  const ordered = useMemo(() => stages.flat(), [stages])
  const maxParallel = useMemo(() => Math.max(1, ...stages.map(s => s.length)), [stages])

  // Switch to top-to-bottom stages when horizontal would crowd or on narrow phones.
  const vertical = tasks.length > 0 && width > 0 && (
    width < stages.length * (large ? 104 : 90) + 78 ||
    (width < 360 && stages.length > 1) ||
    maxParallel > 4
  )

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const measure = () => setWidth(el.clientWidth)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Clear selection if the task no longer exists.
  useEffect(() => {
    if (pinned !== null && !tasks.some(t => t.n === pinned)) setPinned(null)
    if (focused !== null && !tasks.some(t => t.n === focused)) setFocused(null)
    if (hovered !== null && !tasks.some(t => t.n === hovered)) setHovered(null)
  }, [tasks, pinned, focused, hovered])

  const shownN = hovered ?? pinned ?? (focused !== null && focused !== dismissed ? focused : null)
  const activeTask = shownN !== null ? tasks.find(t => t.n === shownN) : undefined

  useEffect(() => { setFullResult(false) }, [activeTask?.n])

  // Draw crisp SVG blood-vein curves between measured start, task buttons, and goal.
  const measureLines = () => {
    const g = graphRef.current
    if (!g || !tasks.length) return
    const gr = g.getBoundingClientRect()
    if (!gr.width || !gr.height) return

    const rectOf = (el: Element | null) => {
      if (!el) return undefined
      const r = el.getBoundingClientRect()
      return {
        x1: r.left - gr.left,
        x2: r.right - gr.left,
        y1: r.top - gr.top,
        y2: r.bottom - gr.top,
        cx: r.left - gr.left + r.width / 2,
        cy: r.top - gr.top + r.height / 2,
      }
    }

    const startR = rectOf(g.querySelector("[data-way-start]"))
    const goalR = rectOf(g.querySelector("[data-goal]"))
    const spots = new Map<number, ReturnType<typeof rectOf>>()
    for (const t of tasks) spots.set(t.n, rectOf(btnRefs.current.get(t.n) ?? null))

    const curve = (a: NonNullable<ReturnType<typeof rectOf>>, b: NonNullable<ReturnType<typeof rectOf>>) => {
      if (vertical) {
        const x1 = a.cx, y1 = a.y2, x2 = b.cx, y2 = b.y1
        const dy = Math.max(12, Math.abs(y2 - y1) * 0.5)
        return `M${x1.toFixed(1)} ${y1.toFixed(1)}C${x1.toFixed(1)} ${(y1 + dy).toFixed(1)} ${x2.toFixed(1)} ${(y2 - dy).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`
      }
      const x1 = a.x2, y1 = a.cy, x2 = b.x1, y2 = b.cy
      const dx = Math.max(12, Math.abs(x2 - x1) * 0.5)
      return `M${x1.toFixed(1)} ${y1.toFixed(1)}C${(x1 + dx).toFixed(1)} ${y1.toFixed(1)} ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`
    }

    const flowTo = (to: Task, from?: Task): Flow => {
      if (delivered || (to.state === "done" && (!from || from.state === "done"))) return "done"
      if (to.state === "running") return "running"
      if (to.state === "stuck") return "stuck"
      return undefined
    }

    const lines: Line[] = []
    const lastTasks = tasks.filter(t => !tasks.some(o => o.after.includes(t.n)))
    const byN = new Map(tasks.map(t => [t.n, t]))

    for (const t of tasks) {
      const b = spots.get(t.n)
      if (!b) continue
      const preds = t.after.filter(n => spots.has(n))
      if (!preds.length && startR) {
        lines.push({
          key: `s-${t.n}`,
          d: curve(startR, b),
          flow: flowTo(t),
          lit: activeTask?.n === t.n,
        })
      }
      for (const p of preds) {
        const a = spots.get(p)
        if (!a) continue
        lines.push({
          key: `${p}-${t.n}`,
          d: curve(a, b),
          flow: flowTo(t, byN.get(p)),
          lit: activeTask?.n === t.n || activeTask?.n === p,
        })
      }
    }

    if (goalR) {
      const endFlow: Flow = delivered ? "done" : state === "judging" || state === "pushing" || state === "push?" || state === "going" ? "running" : undefined
      for (const t of lastTasks) {
        const a = spots.get(t.n)
        if (!a) continue
        lines.push({
          key: `e-${t.n}`,
          d: curve(a, goalR),
          flow: endFlow,
          lit: activeTask?.n === t.n,
        })
      }
    }

    const w = Math.ceil(gr.width)
    const h = Math.ceil(gr.height)
    const sig = lines.map(l => `${l.key}:${l.d}:${l.flow ?? ""}:${l.lit ? 1 : 0}`).join("|")
    if (prevBoxRef.current.w === w && prevBoxRef.current.h === h && prevBoxRef.current.sig === sig) return
    prevBoxRef.current = { w, h, sig }
    setBox({ w, h, lines })
  }

  const measureRef = useRef(measureLines)
  measureRef.current = measureLines
  useLayoutEffect(measureLines, [tasks, state, width, vertical, activeTask?.n])

  const hasTasks = tasks.length > 0
  useEffect(() => {
    const g = graphRef.current
    if (!g || !hasTasks) return
    const ro = new ResizeObserver(() => measureRef.current())
    ro.observe(g)
    return () => ro.disconnect()
  }, [hasTasks])

  if (!tasks.length) {
    return <div ref={wrapRef} className="way way-empty" data-way="" data-state={state} data-compact={compact || undefined} data-large={large || undefined}>
      <div className="way-empty-track" role="img" aria-label={`The way: ${emptyWords[state]}`}>
        <span className="way-start" data-way-start="" aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 12 12"><path d="M2 1.5L10.5 6 2 10.5z" /></svg>
        </span>
        <span className="way-empty-bar" data-flow={emptyFlow}>
          <span className="way-empty-label">{emptyWords[state]}</span>
        </span>
        <span className="way-goal" data-goal="" data-task={goalState} title={delivered ? "Delivered" : "Delivery"} aria-hidden="true">
          <svg width="24" height="24" viewBox="0 0 24 24">
            <path className="gem" d="M12 2L22 12 12 22 2 12z" />
            <path className="tick" d="M8 12.2l2.6 2.7 5.4-5.7" />
          </svg>
        </span>
      </div>
    </div>
  }

  const doneCount = delivered ? tasks.length : tasks.filter(t => t.state === "done").length
  const runningCount = delivered ? 0 : tasks.filter(t => t.state === "running").length

  const moveFocus = (fromN: number, delta: number) => {
    const idx = ordered.findIndex(t => t.n === fromN)
    if (idx < 0) return
    const next = ordered[(idx + delta + ordered.length) % ordered.length]!
    setDismissed(null)
    setHovered(null)
    if (pinned !== null) setPinned(next.n)
    setFocused(next.n)
    btnRefs.current.get(next.n)?.focus()
  }

  const jumpFocus = (index: number) => {
    const next = ordered[index]
    if (!next) return
    setDismissed(null)
    setHovered(null)
    if (pinned !== null) setPinned(next.n)
    setFocused(next.n)
    btnRefs.current.get(next.n)?.focus()
  }

  const closePanel = () => {
    setPinned(null)
    setHovered(null)
    if (focused !== null) setDismissed(focused)
  }

  const summary = activeTask?.summary ?? ""
  const longSummary = summary.length > 260 || summary.split("\n").length > 5
  const shownSummary = longSummary && !fullResult ? `${summary.slice(0, 240).trimEnd()}…` : summary

  return <div ref={wrapRef} className="way" data-way="" data-dir={vertical ? "vertical" : "horizontal"} data-compact={compact || undefined} data-large={large || undefined}>
    <div className="way-head">
      <span className="way-title">The way</span>
      <span className="way-counts">
        <b>{doneCount}/{tasks.length}</b> done
        {runningCount > 0 && <> · <span className="way-live">{runningCount} running</span></>}
      </span>
    </div>

    <div ref={graphRef} className="way-graph" role="group" aria-label={`The way: ${doneCount} of ${tasks.length} tasks done`}>
      {box.w > 0 && box.h > 0 && <svg className="way-lines" width={box.w} height={box.h} viewBox={`0 0 ${box.w} ${box.h}`} aria-hidden="true">
        {box.lines.map(l => <path key={l.key} d={l.d} className="way-line" data-flow={l.flow} data-lit={l.lit || undefined} />)}
      </svg>}

      <span className="way-start" data-way-start="" aria-hidden="true" title="Start">
        <svg width="12" height="12" viewBox="0 0 12 12">
          <path d={vertical ? "M1.5 2L6 10.5 10.5 2z" : "M2 1.5L10.5 6 2 10.5z"} />
        </svg>
      </span>

      <div className="way-stages">
        {stages.map((col, si) => <div key={si} className="way-stage" data-parallel={col.length > 1 || undefined}>
          {col.map(t => {
            const st = delivered ? "done" : t.state
            const role: Role = t.role ?? "builder"
            const isOpen = activeTask?.n === t.n
            const isRelated = !!activeTask && activeTask.n !== t.n && (activeTask.after.includes(t.n) || t.after.includes(activeTask.n))
            const label = [
              `Task ${t.n}: ${t.title}`,
              roleNames[role],
              taskStateWord(t, delivered),
              t.run?.server ? `on ${t.run.server}` : "",
              t.tries > 1 ? `try ${t.tries}` : "",
            ].filter(Boolean).join(", ")

            return <button
              key={t.id}
              ref={el => { if (el) btnRefs.current.set(t.n, el); else btnRefs.current.delete(t.n) }}
              type="button"
              className="way-node"
              data-n={t.n}
              data-task={st}
              data-active={isOpen || undefined}
              data-related={isRelated || undefined}
              aria-expanded={isOpen}
              aria-controls={isOpen ? panelId : undefined}
              aria-label={label}
              onClick={() => {
                setHovered(null)
                if (pinned === t.n) { setPinned(null); setDismissed(t.n) }
                else { setDismissed(null); setPinned(t.n) }
              }}
              onMouseEnter={() => setHovered(t.n)}
              onMouseLeave={() => setHovered(cur => cur === t.n ? null : cur)}
              onFocus={() => { setFocused(t.n); if (dismissed !== t.n) setDismissed(null) }}
              onBlur={e => {
                if (!e.currentTarget.closest("[data-way]")?.contains(e.relatedTarget as Node | null)) {
                  setFocused(null)
                  setDismissed(null)
                }
              }}
              onKeyDown={e => {
                if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); moveFocus(t.n, 1) }
                else if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); moveFocus(t.n, -1) }
                else if (e.key === "Home") { e.preventDefault(); jumpFocus(0) }
                else if (e.key === "End") { e.preventDefault(); jumpFocus(ordered.length - 1) }
                else if (e.key === "Escape" && activeTask) { e.preventDefault(); e.stopPropagation(); closePanel() }
              }}
            >
              <span className="node-top">
                <span className="node-num">{t.n}</span>
                <RoleIcon role={role} />
                <span className="node-mark" aria-hidden="true">
                  {st === "done" ? <svg width="11" height="11" viewBox="0 0 12 12"><path d="M2 6.3l2.7 2.7 5.3-5.6" /></svg>
                    : st === "running" ? <i className="node-pulse" />
                    : st === "stuck" ? <svg width="11" height="11" viewBox="0 0 12 12"><path d="M6 2v5 M6 9.2v1" /></svg>
                    : <i className="node-wait" />}
                </span>
              </span>
              <span className="node-role">{roleShort[role]}</span>
            </button>
          })}
        </div>)}
      </div>

      <span className="way-goal" data-goal="" data-task={goalState} title={delivered ? "Delivered" : "Delivery"} aria-label={delivered ? "Delivered" : "Delivery"} role="img">
        <svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true">
          <path className="gem" d="M12 2L22 12 12 22 2 12z" />
          <path className="tick" d="M8 12.2l2.6 2.7 5.4-5.7" />
        </svg>
      </span>
    </div>

    {activeTask && <div id={panelId} className="way-detail" role="region" aria-label={`Task ${activeTask.n} details`} data-task={delivered ? "done" : activeTask.state}
      onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closePanel() } }}>
      <header className="way-detail-head">
        <div>
          <span className="way-detail-kicker">
            Task {activeTask.n} · <RoleIcon role={activeTask.role ?? "builder"} size={12} /> {roleNames[activeTask.role ?? "builder"]}
          </span>
          <p className="way-detail-title">{activeTask.title}</p>
        </div>
        <div className="way-detail-actions">
          <span className="way-pill" data-task={delivered ? "done" : activeTask.state}>{taskStateWord(activeTask, delivered)}</span>
          <button type="button" className="icon-button way-close" aria-label="Close task details" onClick={closePanel}><Icon name="close" size={14} /></button>
        </div>
      </header>

      <dl className="way-facts">
        <div>
          <dt>Who</dt>
          <dd>{roleNames[activeTask.role ?? "builder"]}{!guest && taskModel(activeTask) ? <> · <code title={taskModel(activeTask)}>{formatModel(taskModel(activeTask))}</code></> : ""}</dd>
        </div>
        {!guest && activeTask.run?.server && <div><dt>Server</dt><dd>{activeTask.run.server}</dd></div>}
        {activeTask.run && <div><dt>Time</dt><dd><RunTime run={activeTask.run} /></dd></div>}
        {activeTask.tries > 0 && <div><dt>Tries</dt><dd>{activeTask.tries}</dd></div>}
        {activeTask.after.length > 0 && <div><dt>After</dt><dd>{activeTask.after.map(n => `#${n}`).join(", ")}</dd></div>}
        {!guest && activeTask.run && safeLink(activeTask.run.link) && <div>
          <dt>Thread</dt>
          <dd><a className="thread" href={safeLink(activeTask.run.link)} target="_blank" rel="noreferrer">Open thread<Icon name="out" size={12} /></a></dd>
        </div>}
      </dl>

      {!guest && <TaskCheck t={activeTask} />}
      {activeTask.why && <p className="why">{activeTask.why}</p>}
      {summary && <div className="way-result">
        <Markdown text={shownSummary} />
        {longSummary && <button type="button" className="quiet more-btn" aria-expanded={fullResult} onClick={() => setFullResult(v => !v)}>{fullResult ? "Show less" : "Show all"}</button>}
      </div>}
      {!summary && !activeTask.why && activeTask.done_means && <p className="way-hint"><b>Done means:</b> {activeTask.done_means}</p>}
    </div>}
  </div>
})
