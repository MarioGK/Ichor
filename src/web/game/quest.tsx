/**
 * Game-HUD Quest Page (src/web/game/quest.tsx).
 * Drop-in replacement for src/web/questpage.tsx (same QuestPage props + useLive).
 *
 * First sight at 390x844 without scrolling follows docs/ui.md:
 *   1. What it is (HUD plate: title, plain gets, why if delayed/waiting, state, ETA, progress)
 *   2. You (gold plate with primary action, rendered ONLY when owner must act)
 *   3. Now (who is at work right now, live ticking clock — never buried at item 19)
 *   4. Left (at most 5 remaining steps + ETA)
 *   5. Developer numbers (Round, Parts, Agents, Checks, Branch/Commit, Steps — tooltips + one-tap open)
 *
 * Below / 1440px strategy layout:
 *   - The Judge's fight & live victory moment (fight.tsx)
 *   - Plan (open automatically when waiting for Go)
 *   - Parts map (parallel stages & dependencies with blood-vein SVG curves, folded done parts, inline proof)
 *   - What was asked, Steps & minutes breakdown, and folded Developer Details (raw why, threads, commit, leftover, learned, timeline)
 */
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { badge, eventReason, partialNote, say, steps, taskSay, usual, usualWords, type QuestStep, type Status, type Usual } from "../../status.ts"
import type { Happened, Leader, Media, Project, Quest, Role, Room, Run, Server, Task, User } from "../../types.ts"
import { Attachment } from "../chat.tsx"
import { feel } from "../effects/feel.ts"
import { triggerMoment } from "../effects/stage.ts"
import { order, useAllTasks, useLeader, useLive, useProjectArchived, useRole, useTasks } from "../live.ts"
import { Markdown } from "../markdown.tsx"
import { hasLeftOver, isBehind, LeftOver, shortModel, taskModel } from "../promises.tsx"
import { questPath } from "../quest.tsx"
import { useJumpSeq } from "../search.tsx"
import { busy, clock, day, go, isShortCheck, mark, over, safeLink, span, WorkspaceLogo } from "../ui.tsx"
import { formatModel, RoleIcon } from "../way.tsx"
import {
  JudgeFight,
  ProofShots,
  shouldShowJudgeFight,
  type TryTarget,
} from "./fight.tsx"
import { questGlance } from "./glance.ts"
import {
  Button,
  Done,
  Empty,
  formatEta,
  formatMs,
  Glyph,
  KeysHelp,
  Left,
  Meter,
  Now,
  Plate,
  pushToast,
  Ring,
  SigilFrame,
  Stats,
  Tag,
  Tip,
  TipAnnouncer,
  ToastStack,
  useClock,
  useKeys,
  You,
  type ProgressParts,
} from "./kit.tsx"
import type { Move, QuestGlance, Stat, Tone } from "./types.ts"

// ==========================================================================
// 1. REAL-PARTS PROGRESS HELPER
// ==========================================================================

const ONE_MIN = 60_000

function progressPartsOf(q: Quest, tasks: Task[]): ProgressParts | undefined {
  if (!tasks.length) return undefined
  if (q.state === "delivered") return { done: tasks.length, total: tasks.length }
  const done = tasks.filter(t => t.state === "done").length
  const active = tasks.filter(t => t.state === "running").length
  return { done, active, total: tasks.length }
}

// ==========================================================================
// 2. HELPERS: Hardness, FoldText, FoldWords, Timeline
// ==========================================================================

const HARD_WORDS = ["", "Trivial", "Light", "Steady", "Hard", "Heavy"]

function Hardness({ value }: { value: number }) {
  const n = Math.min(5, Math.max(1, Math.round(value)))
  return (
    <span className="gq-hard" aria-label={`Hardness ${n} of 5: ${HARD_WORDS[n]}`}>
      <span className="gq-hard-pips" aria-hidden="true">
        {[1, 2, 3, 4, 5].map(i => <i key={i} data-on={i <= n || undefined} />)}
      </span>
      <span>{HARD_WORDS[n]} ({n}/5)</span>
    </span>
  )
}

function FoldText({ text, limit, quote }: { text: string; limit: number; quote?: boolean }) {
  const [open, setOpen] = useState(false)
  const lines = text.split("\n")
  const long = text.length > limit || lines.length > 6
  const clipped = (() => {
    if (!long || open) return text
    const slice = lines.length > 6 ? lines.slice(0, 5).join("\n") : text.slice(0, limit)
    const cut = slice.length > limit ? slice.slice(0, limit) : slice
    const sp = cut.lastIndexOf(" ")
    const clean = sp > limit * 0.6 ? cut.slice(0, sp) : cut
    return `${clean.trimEnd()}…`
  })()
  return (
    <div className="gq-fold-text">
      {quote ? <blockquote className="gq-quote">{clipped}</blockquote> : <Markdown text={clipped} />}
      {long && (
        <Button kind="quiet" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? "Show less" : "Show all"}
        </Button>
      )}
    </div>
  )
}

function FoldWords({ words }: { words: string[] }) {
  const [all, setAll] = useState(false)
  const many = words.length > 2
  const shown = all || !many ? words : words.slice(0, 2)
  return (
    <div className="gq-words">
      {shown.map((w, i) => <FoldText key={i} text={w} limit={240} quote />)}
      {many && (
        <Button kind="quiet" size="sm" aria-expanded={all} onClick={() => setAll(v => !v)}>
          {all ? "Show fewer" : `Show all (${words.length})`}
        </Button>
      )}
    </div>
  )
}

function RunElapsed({ run, now }: { run: Run; now?: number }) {
  const live = useClock(run.ended !== undefined ? run.ended : now)
  return <span className="gk-num">{span(Math.max(0, (run.ended ?? live) - run.started))}</span>
}

function ThreadLink({ run }: { run: Run }) {
  const href = safeLink(run.link)
  if (!href) return null
  return (
    <a className="gq-thread-link" href={href} target="_blank" rel="noreferrer" title="Open the thread in T3 Code">
      Thread
    </a>
  )
}

type TimelineItem = {
  key: string
  at: number
  order: number
  kind: Happened["what"]
  text: string
  plainWhy?: string
  why?: string
  whyPlain?: boolean
  server?: string
}

function buildTimeline(
  q: Quest,
  tasks: Task[],
  leaders: Leader[],
  users: User[],
  hero?: Leader,
): { items: TimelineItem[]; legacy: boolean; partial: boolean; undatedFound: string[] } {
  const taskByN = new Map(tasks.map(t => [t.n, t]))
  const taskLabel = (n?: number) => {
    if (n === undefined) return "A part"
    const t = taskByN.get(n)
    return t ? `Part #${n}, ${t.title}` : `Part #${n}`
  }
  const whoName = (who?: string) => {
    if (!who) return undefined
    return leaders.find(l => l.id === who)?.name ?? users.find(u => u.id === who)?.name ?? who
  }

  if (q.events?.length) {
    let first = q.events[0]!
    for (let i = 1; i < q.events.length; i++) if (q.events[i]!.at < first.at) first = q.events[i]!
    const partial = first.what !== "posted"

    const items: TimelineItem[] = []
    for (let i = 0; i < q.events.length; i++) {
      const e = q.events[i]!
      if (e.what === "step") continue
      const name = whoName(e.who)
      let text = ""
      let plainWhy: string | undefined
      const why = e.why?.trim() || undefined
      let whyPlain = false
      switch (e.what) {
        case "posted": text = "Quest posted"; break
        case "taken": text = name ? `${name} took the quest` : "A Leader took the quest"; break
        case "leader": text = name ? `${name} started planning` : "Leader started planning"; break
        case "planned": text = "Plan ready"; break
        case "go": text = "You gave the Go"; break
        case "added": text = "You added a note"; whyPlain = true; break
        case "begun": text = `${taskLabel(e.n)} began`; break
        case "check": text = e.n !== undefined ? `Helper checked part #${e.n}` : "Helper check began"; break
        case "done": text = `${taskLabel(e.n)} is done`; break
        case "again":
          text = e.who === "judge" ? "Trial by the Judge runs again"
            : e.who === "leader" ? "Leader tries again"
            : e.who === "check" ? (e.n !== undefined ? `Check of part #${e.n} tries again` : "Helper check tries again")
            : `${taskLabel(e.n)} tries again`
          plainWhy = eventReason(e, tasks)
          break
        case "lost":
          text = e.who === "leader" ? "Leader run ended without a result"
            : e.who === "judge" ? "Judge run ended without a result"
            : e.who === "check" ? (e.n !== undefined ? `Check of part #${e.n} ended without a result` : "Helper check ended without a result")
            : e.who === "task" ? `${taskLabel(e.n)} ended without a result`
            : "A run ended without a result"
          plainWhy = eventReason(e, tasks)
          break
        case "judge": text = e.n ? `Trial by the Judge began, round ${e.n}` : "Trial by the Judge began"; break
        case "back":
          text = e.n ? `The Judge sent it back, round ${e.n}` : "The Judge sent it back"
          plainWhy = eventReason(e, tasks)
          break
        case "passed": text = e.n ? `The Judge passed it, round ${e.n}` : "The Judge passed it"; break
        case "pushing": text = "Adding to the project"; break
        case "delivered": text = "Delivered"; break
        case "stuck":
          text = "Stuck"
          plainWhy = eventReason(e, tasks)
          break
        case "paused": text = "Paused"; break
        case "resumed": text = "Resumed"; break
        case "stopped": text = "Stopped"; break
        case "waits":
          text = e.cause === "room" ? "Waiting for a server"
            : e.cause === "quest" ? "Waiting for another quest"
            : e.cause === "owner" ? "Waiting for you"
            : e.cause === "limit" ? "Waiting for a model limit"
            : e.cause === "git" ? "Waiting for the project storage"
            : "Waiting"
          plainWhy = eventReason(e, tasks)
          break
        case "on": text = "Wait is over"; break
        default: text = "Quest updated"; break
      }
      items.push({ key: `ev-${i}-${e.at}`, at: e.at, order: i, kind: e.what, text, plainWhy, why, whyPlain, server: e.server })
    }
    return { items, legacy: false, partial, undatedFound: [] }
  }

  const items: TimelineItem[] = []
  let seq = 0
  const push = (at: number | undefined, rank: number, kind: Happened["what"], text: string, extra?: { plainWhy?: string; why?: string; server?: string }) => {
    if (!at) return
    items.push({ key: `leg-${seq++}-${at}`, at, order: rank, kind, text, ...extra })
  }

  push(q.at, 1, "posted", "Quest posted")
  if (q.leader?.started) push(q.leader.started, 2, "taken", hero ? `${hero.name} started planning` : "Leader started", { server: q.leader.server })
  if (q.leader?.ended) push(q.leader.ended, 3, "planned", hero ? `${hero.name} finished planning` : "Leader finished", { server: q.leader.server })
  for (const t of tasks) {
    if (t.run?.started) push(t.run.started, 4, "begun", `${taskLabel(t.n)} began`, { server: t.run.server })
    if (t.run?.ended) {
      if (t.state === "done") push(t.run.ended, 5, "done", `${taskLabel(t.n)} is done`, { server: t.run.server })
      else if (t.state === "stuck") {
        const plainWhy = t.why ? eventReason({ at: t.run.ended, what: "stuck", why: t.why }, tasks) : undefined
        push(t.run.ended, 5, "stuck", `${taskLabel(t.n)} got stuck`, { plainWhy, why: t.why, server: t.run.server })
      } else {
        const plainWhy = t.why ? eventReason({ at: t.run.ended, what: "again", n: t.n, why: t.why }, tasks) : undefined
        push(t.run.ended, 5, "again", `${taskLabel(t.n)} ended`, { plainWhy, why: t.why, server: t.run.server })
      }
    }
  }
  if (q.judge?.started) push(q.judge.started, 6, "judge", q.round > 0 ? `Trial by the Judge began, round ${q.round}` : "Trial by the Judge began", { server: q.judge.server })
  if (q.judge?.ended) {
    const passed = !!q.evidence?.length || q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "delivered"
    push(q.judge.ended, 7, passed ? "passed" : "judge",
      passed
        ? (q.round > 0 ? `The Judge passed it, round ${q.round}` : "The Judge passed it")
        : (q.round > 0 ? `Judge round ${q.round} ended` : "Judge ended"),
      { server: q.judge.server })
  }
  if (q.ended) {
    const endKind: Happened["what"] = q.state === "delivered" ? "delivered" : q.state === "stopped" ? "stopped" : "stuck"
    const endText = q.state === "delivered" ? "Delivered" : q.state === "stopped" ? "Stopped" : badge(q)
    push(q.ended, 8, endKind, endText)
  }

  items.sort((a, b) => a.at - b.at || a.order - b.order)
  return { items, legacy: true, partial: true, undatedFound: q.found?.filter(Boolean) ?? [] }
}

// ==========================================================================
// 3. PARTS MAP — Visual dependency stages (parallel side by side, done fold,
//    inline proof & details in place)
// ==========================================================================

type TaskVis = "done" | "running" | "checking" | "waiting" | "stuck" | "stopped"

function taskVis(t: Task, q: Quest): TaskVis {
  if (q.state === "delivered" || t.state === "done") return "done"
  if (q.state === "stopped") return "stopped"
  if (t.check && !t.check.ended) return "checking"
  if (t.state === "running") return "running"
  if (t.state === "stuck") return "stuck"
  return "waiting"
}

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

type MapLine = { key: string; d: string; flow: "done" | "running" | "stuck" | undefined; lit?: boolean }

const PartsMap = memo(function PartsMap({
  q,
  tasks,
  guest,
  now,
  selectedId,
  onSelect,
  showDoneMap,
  onToggleDoneMap,
  flashedTaskId,
}: {
  q: Quest
  tasks: Task[]
  guest?: boolean
  now?: number
  selectedId: string | null
  onSelect: (id: string | null) => void
  showDoneMap: boolean
  onToggleDoneMap: () => void
  flashedTaskId?: string
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const graphRef = useRef<HTMLDivElement>(null)
  const nodeRefs = useRef(new Map<number, HTMLButtonElement>())
  const detailId = useId()
  const [width, setWidth] = useState(0)
  const [box, setBox] = useState<{ w: number; h: number; lines: MapLine[] }>({ w: 0, h: 0, lines: [] })
  const prevSig = useRef("")

  const allStages = useMemo(() => computeStages(tasks), [tasks])
  const delivered = q.state === "delivered"

  const doneTasks = useMemo(() => tasks.filter(t => delivered || t.state === "done"), [tasks, delivered])
  const activeTasks = useMemo(() => tasks.filter(t => !(delivered || t.state === "done")), [tasks, delivered])

  // Fold completed earlier stages when there are many done tasks AND active tasks still running
  const canFoldStages = !delivered && activeTasks.length > 0 && doneTasks.length >= 3
  const visibleStages = useMemo(() => {
    if (!canFoldStages || showDoneMap) return allStages
    // Keep stages that have at least one non-done task, plus the immediately preceding dependency stage if helpful
    const nonDoneIndices = new Set<number>()
    allStages.forEach((col, i) => {
      if (col.some(t => t.state !== "done")) nonDoneIndices.add(i)
    })
    const kept = allStages.filter((_, i) => nonDoneIndices.has(i))
    return kept.length ? kept : allStages.slice(-2)
  }, [allStages, canFoldStages, showDoneMap])

  const visibleTasks = useMemo(() => visibleStages.flat(), [visibleStages])
  const foldedCount = tasks.length - visibleTasks.length
  const maxParallel = useMemo(() => Math.max(1, ...visibleStages.map(s => s.length)), [visibleStages])

  const vertical = visibleTasks.length > 0 && width > 0 && (
    width < visibleStages.length * 144 + 40 ||
    (width < 480 && visibleStages.length > 2) ||
    maxParallel > 4
  )

  const selectedTask = selectedId ? tasks.find(t => t.id === selectedId) : undefined

  const measureLines = useCallback(() => {
    const g = graphRef.current
    if (!g || !visibleTasks.length) return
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

    const spots = new Map<number, ReturnType<typeof rectOf>>()
    for (const t of visibleTasks) spots.set(t.n, rectOf(nodeRefs.current.get(t.n) ?? null))
    const byN = new Map(visibleTasks.map(t => [t.n, t]))

    const curve = (a: NonNullable<ReturnType<typeof rectOf>>, b: NonNullable<ReturnType<typeof rectOf>>) => {
      if (vertical) {
        const x1 = a.cx, y1 = a.y2, x2 = b.cx, y2 = b.y1
        const dy = Math.max(10, Math.abs(y2 - y1) * 0.5)
        return `M${x1.toFixed(1)} ${y1.toFixed(1)}C${x1.toFixed(1)} ${(y1 + dy).toFixed(1)} ${x2.toFixed(1)} ${(y2 - dy).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`
      }
      const x1 = a.x2, y1 = a.cy, x2 = b.x1, y2 = b.cy
      const dx = Math.max(12, Math.abs(x2 - x1) * 0.5)
      return `M${x1.toFixed(1)} ${y1.toFixed(1)}C${(x1 + dx).toFixed(1)} ${y1.toFixed(1)} ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`
    }

    const lines: MapLine[] = []
    for (const t of visibleTasks) {
      const b = spots.get(t.n)
      if (!b) continue
      for (const p of t.after) {
        const a = spots.get(p)
        if (!a) continue
        const from = byN.get(p)
        const flow: MapLine["flow"] =
          delivered || (t.state === "done" && (!from || from.state === "done")) ? "done"
          : t.state === "running" ? "running"
          : t.state === "stuck" ? "stuck"
          : undefined
        lines.push({
          key: `${p}-${t.n}`,
          d: curve(a, b),
          flow,
          lit: selectedTask?.n === t.n || selectedTask?.n === p,
        })
      }
    }

    const w = Math.ceil(gr.width)
    const h = Math.ceil(gr.height)
    const sig = `${w}x${h}:${lines.map(l => `${l.key}:${l.d}:${l.flow ?? ""}:${l.lit ? 1 : 0}`).join("|")}`
    if (prevSig.current === sig) return
    prevSig.current = sig
    setBox({ w, h, lines })
  }, [visibleTasks, vertical, delivered, selectedTask?.n])

  useLayoutEffect(measureLines, [measureLines])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const sync = () => {
      if (el.clientWidth > 0) setWidth(el.clientWidth)
      measureLines()
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    if (graphRef.current) ro.observe(graphRef.current)
    return () => ro.disconnect()
  }, [measureLines])

  const moveFocus = (fromN: number, delta: number) => {
    const idx = visibleTasks.findIndex(t => t.n === fromN)
    if (idx < 0) return
    const next = visibleTasks[(idx + delta + visibleTasks.length) % visibleTasks.length]!
    onSelect(next.id)
    feel("switch", { silent: true })
    nodeRefs.current.get(next.n)?.focus()
  }

  if (!tasks.length) return null

  const taskShots = selectedTask ? (q.shots ?? []).filter(s => s.by === "builder" && s.n === selectedTask.n) : []

  return (
    <Plate as="section" tone="calm" cut="md" className="gq-parts" aria-label="Parts map" data-target="way">
      <div className="gq-sec-head">
        <div className="gq-sec-title">
          <h2>Parts map</h2>
          <span className="gq-sec-sub gk-num">
            {doneTasks.length}/{tasks.length} done
            {activeTasks.length > 0 ? ` · ${activeTasks.length} left` : ""}
          </span>
        </div>
        {canFoldStages && showDoneMap && (
          <Button
            kind="quiet"
            size="sm"
            aria-expanded={showDoneMap}
            onClick={onToggleDoneMap}
          >
            Fold done stages
          </Button>
        )}
      </div>

      {foldedCount > 0 && (
        <button
          type="button"
          className="gq-folded-strip"
          onClick={e => {
            feel("open", { el: e.currentTarget })
            onToggleDoneMap()
          }}
        >
          <span className="gk-done-left">
            <Glyph name="check" size={14} />
            <span>{foldedCount} earlier done {foldedCount === 1 ? "part" : "parts"} folded</span>
          </span>
          <span className="gq-folded-cta">Expand map</span>
        </button>
      )}

      {/* Stage dependency graph */}
      <div ref={wrapRef} className="gq-map-wrap" data-dir={vertical ? "vertical" : "horizontal"}>
        <div ref={graphRef} className="gq-map-graph" role="group" aria-label="Part dependencies">
          {box.w > 0 && box.h > 0 && box.lines.length > 0 && (
            <svg
              className="gq-map-lines"
              width={box.w}
              height={box.h}
              viewBox={`0 0 ${box.w} ${box.h}`}
              aria-hidden="true"
            >
              {box.lines.map(l => (
                <path key={l.key} d={l.d} className="gq-map-line" data-flow={l.flow} data-lit={l.lit || undefined} />
              ))}
            </svg>
          )}

          <div className="gq-map-stages">
            {visibleStages.map((stage, si) => (
              <div
                key={si}
                className="gq-map-stage"
                data-parallel={stage.length > 1 || undefined}
                aria-label={stage.length > 1 ? `Parallel stage (${stage.length} side by side)` : "Stage"}
              >
                {stage.length > 1 && <span className="gq-stage-label">Side by side</span>}
                {stage.map(t => {
                  const st = taskVis(t, q)
                  const ts = taskSay(t, q, tasks)
                  const role: Role = t.role ?? "builder"
                  const isSelected = selectedTask?.id === t.id
                  const isRelated =
                    !!selectedTask &&
                    selectedTask.n !== t.n &&
                    (selectedTask.after.includes(t.n) || t.after.includes(selectedTask.n))
                  const isFlashed = flashedTaskId === t.id

                  return (
                    <button
                      key={t.id}
                      ref={el => {
                        if (el) nodeRefs.current.set(t.n, el)
                        else nodeRefs.current.delete(t.n)
                      }}
                      type="button"
                      className="gq-node"
                      data-n={t.n}
                      data-task-id={t.id}
                      data-target={`task:${t.id}`}
                      data-task={st}
                      data-role={role}
                      data-selected={isSelected || undefined}
                      data-related={isRelated || undefined}
                      data-flash={isFlashed || undefined}
                      aria-expanded={isSelected}
                      aria-controls={isSelected ? detailId : undefined}
                      onClick={e => {
                        const next = isSelected ? null : t.id
                        feel(next ? "open" : "close", { el: e.currentTarget })
                        onSelect(next)
                      }}
                      onKeyDown={e => {
                        if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                          e.preventDefault()
                          moveFocus(t.n, 1)
                        } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                          e.preventDefault()
                          moveFocus(t.n, -1)
                        } else if (e.key === "Escape" && isSelected) {
                          e.preventDefault()
                          e.stopPropagation()
                          onSelect(null)
                        }
                      }}
                    >
                      <span className="gq-node-head">
                        <span className="gq-node-num gk-mono">#{t.n}</span>
                        <span className="gq-node-role">
                          <RoleIcon role={role} size={12} />
                          <span>{ts.who}</span>
                        </span>
                        <span className="gq-node-state" data-task={st}>{ts.word}</span>
                      </span>
                      <span className="gq-node-title">{ts.title}</span>
                      {(ts.waits || ts.again) && (
                        <span className="gq-node-note">{ts.again ?? ts.waits}</span>
                      )}
                      {t.after.length > 0 && (
                        <span className="gq-node-after gk-mono">
                          After {t.after.map(n => `#${n}`).join(", ")}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Inline Proof & Details panel for the selected part */}
      {selectedTask && (() => {
        const ts = taskSay(selectedTask, q, tasks)
        const st = taskVis(selectedTask, q)
        const role: Role = selectedTask.role ?? "builder"
        const model = taskModel(selectedTask)
        const tone: Tone = st === "done" ? "done" : st === "stuck" ? "bad" : st === "running" || st === "checking" ? "run" : "calm"

        return (
          <div
            id={detailId}
            className="gq-part-detail"
            data-task={st}
            role="region"
            aria-label={`Part ${selectedTask.n} details`}
          >
            <header className="gq-part-detail-head">
              <div className="gq-part-detail-titles">
                <div className="gq-part-detail-kicker">
                  <span className="gk-mono">Part #{selectedTask.n}</span>
                  <span>·</span>
                  <RoleIcon role={role} size={13} />
                  <span>{ts.who}</span>
                  <Tag tone={tone} shape={st === "done" ? "check" : st === "stuck" ? "repair" : "dot"}>
                    {ts.word}
                  </Tag>
                </div>
                <h3 className="gq-part-detail-title">{selectedTask.title}</h3>
              </div>
              <Button
                kind="quiet"
                size="sm"
                icon={<Glyph name="close" size={14} />}
                aria-label="Close part details"
                onClick={() => onSelect(null)}
              >
                Close
              </Button>
            </header>

            {ts.result && <p className="gq-part-result">{ts.result}</p>}
            {ts.waits && <p className="gq-part-warn">{ts.waits}</p>}
            {ts.again && <p className="gq-part-warn">{ts.again}</p>}

            {/* Proof & summary right in place */}
            {selectedTask.checked && (
              <div className="gq-part-block">
                <span className="gq-kicker">Proof & check</span>
                <p className="gq-part-checked">{selectedTask.checked}</p>
              </div>
            )}

            {selectedTask.summary && (
              <div className="gq-part-block">
                <span className="gq-kicker">Output summary</span>
                <Markdown text={selectedTask.summary} />
              </div>
            )}

            {taskShots.length > 0 && <ProofShots shots={taskShots} label={`Part #${selectedTask.n} pictures`} />}

            {!guest && (
              <>
                {selectedTask.brief && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Brief</span>
                    <Markdown text={selectedTask.brief} />
                  </div>
                )}

                {selectedTask.done_means && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Done means</span>
                    <Markdown text={selectedTask.done_means} />
                  </div>
                )}

                <dl className="gq-facts">
                  {selectedTask.tries > 0 && <div><dt>Tries</dt><dd className="gk-num">{selectedTask.tries}</dd></div>}
                  {model && <div><dt>Model</dt><dd><code className="gk-mono" title={model}>{formatModel(model)}</code></dd></div>}
                  {selectedTask.run?.server && <div><dt>Server</dt><dd>{selectedTask.run.server}</dd></div>}
                  {selectedTask.run && <div><dt>Time</dt><dd><RunElapsed run={selectedTask.run} now={now} /></dd></div>}
                  {selectedTask.run?.branch && <div><dt>Branch</dt><dd><code className="gk-mono">{selectedTask.run.branch}</code></dd></div>}
                  {selectedTask.commit && <div><dt>Commit</dt><dd><code className="gk-mono">{selectedTask.commit.slice(0, 10)}</code></dd></div>}
                  {selectedTask.after.length > 0 && <div><dt>After</dt><dd className="gk-mono">{selectedTask.after.map(n => `#${n}`).join(", ")}</dd></div>}
                  {!!selectedTask.held?.length && <div><dt>Held for file</dt><dd>{selectedTask.held.map(h => `#${h.n} (${h.file})`).join(", ")}</dd></div>}
                  {selectedTask.run && safeLink(selectedTask.run.link) && (
                    <div><dt>Builder thread</dt><dd><ThreadLink run={selectedTask.run} /></dd></div>
                  )}
                  {selectedTask.check && (
                    <>
                      <div><dt>Check server</dt><dd>{selectedTask.check.server}</dd></div>
                      <div><dt>Check time</dt><dd><RunElapsed run={selectedTask.check} now={now} /></dd></div>
                      {selectedTask.check.model && <div><dt>Check model</dt><dd><code className="gk-mono">{formatModel(selectedTask.check.model)}</code></dd></div>}
                      {selectedTask.check.branch && <div><dt>Check branch</dt><dd><code className="gk-mono">{selectedTask.check.branch}</code></dd></div>}
                      {safeLink(selectedTask.check.link) && <div><dt>Check thread</dt><dd><ThreadLink run={selectedTask.check} /></dd></div>}
                    </>
                  )}
                </dl>

                {!!selectedTask.files?.length && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Files</span>
                    <ul className="gq-file-list">
                      {selectedTask.files.map((f, i) => <li key={i}><code className="gk-mono">{f}</code></li>)}
                    </ul>
                  </div>
                )}

                {selectedTask.why && (
                  <div className="gq-part-block gq-raw-why">
                    <span className="gq-kicker">Raw reason</span>
                    <Markdown text={selectedTask.why} />
                  </div>
                )}

                {!!selectedTask.tried?.length && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Earlier tries</span>
                    <ol className="gq-tried-list">
                      {selectedTask.tried.map((item, i) => <li key={i}><Markdown text={item} /></li>)}
                    </ol>
                  </div>
                )}
              </>
            )}
          </div>
        )
      })()}

      {/* Folded Done list so completed parts stay one tap away without burying active work */}
      {doneTasks.length > 0 && (
        <Done
          label="Done parts"
          items={doneTasks.map(t => {
            const ts = taskSay(t, q, tasks)
            const ms = !guest && t.run ? (t.run.ended ?? now ?? Date.now()) - t.run.started : undefined
            return {
              key: t.id,
              text: `#${t.n} ${ts.title}`,
              state: "done" as const,
              ms,
              proof: ts.result,
            }
          })}
          onItem={line => {
            if (!showDoneMap && canFoldStages) onToggleDoneMap()
            onSelect(line.key)
          }}
        />
      )}
    </Plate>
  )
})

// ==========================================================================
// 4. STEP BREAKDOWN (Plan -> Build -> Check -> Judge -> Live with minutes)
// ==========================================================================

const StepBreakdown = memo(function StepBreakdown({
  stepList,
  usualMap,
  guest,
}: {
  stepList: QuestStep[]
  usualMap?: Usual
  guest?: boolean
}) {
  const current = stepList.find(s => s.state === "now" || s.state === "stuck")
  const usualText = !guest && current ? usualWords(usualMap?.[current.step]) : undefined

  return (
    <Plate as="section" tone="calm" cut="md" className="gq-steps-card" aria-label="Quest steps">
      <div className="gq-sec-head">
        <h2>Steps & minutes</h2>
        {usualText && current && <span className="gq-sec-sub">{current.label}: {usualText}</span>}
      </div>
      <ol className="gq-steps" data-way="">
        {stepList.map(s => {
          const isCur = s.state === "now" || s.state === "stuck"
          const showMs = !guest && s.ms !== undefined && (s.state === "done" || isCur)
          const u = !guest ? usualMap?.[s.step] : undefined
          const overRange = !!(showMs && u && u.high > 0 && s.ms! > u.high * ONE_MIN * 1.15)
          return (
            <li
              key={s.step}
              className="gq-step"
              data-step={s.step}
              data-state={s.state}
              data-over={overRange || undefined}
              aria-current={isCur ? "step" : undefined}
            >
              <span
                className="gq-step-dot"
                data-way-start={s.step === "plan" ? "" : undefined}
                data-goal={s.step === "live" ? "" : undefined}
                aria-hidden="true"
              >
                {s.state === "done" ? <Glyph name="check" size={11} /> : s.state === "stuck" ? <Glyph name="repair" size={11} /> : null}
              </span>
              <span className="gq-step-label">{s.label}</span>
              <span className="gq-step-time gk-num">
                {showMs ? span(s.ms!) : s.state === "done" ? "Done" : "—"}
              </span>
            </li>
          )
        })}
      </ol>
    </Plate>
  )
})

// ==========================================================================
// 5. QUEST COMMANDS (Secondary orders + inline composer + model chooser)
// ==========================================================================

function QuestOrders({
  q,
  status,
  youMoves,
  tell,
  canAct,
  composerMode,
  onComposerMode,
}: {
  q: Quest
  status: Status
  youMoves?: readonly Move[]
  tell: (what: string, text?: string) => boolean
  canAct: boolean
  composerMode: "change" | "add" | null
  onComposerMode: (m: "change" | "add" | null) => void
}) {
  const [draft, setDraft] = useState("")
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (composerMode) {
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [composerMode])

  if (!canAct) return null

  const youIds = new Set((youMoves ?? []).map(m => m.id))
  const mainAction = status.act?.what
  const showAnyway = isBehind(q) && mainAction !== "anyway"
  const showResume = q.state === "paused" && mainAction !== "resume"
  const showStoppedAgain = q.state === "stopped"
  const showChanges = (q.state === "asking" || q.state === "push?" || q.state === "stuck") && !youIds.has("change")
  const showAdds = busy(q) || q.state === "posted" || q.state === "paused"
  const showPause = ["posted", "planning", "working", "judging"].includes(q.state)
  const showStop = q.state !== "stopped" && q.state !== "delivered" && !youIds.has("stop")
  const showModels = !!(q.wants && !over(q))

  const shownModelIds = new Set((youMoves ?? []).filter(m => m.id.startsWith("model:")).map(m => m.id.slice(6)))
  const otherModels = showModels && q.wants
    ? q.wants.models.filter(m => !shownModelIds.has(m.model))
    : []

  // When paused or behind (non-urgent action), expose the quick action cleanly too
  const showQuickAct = !status.needs && !!status.act && (q.state === "paused" || isBehind(q))

  const hasRow = showQuickAct || showAnyway || showResume || showStoppedAgain || showChanges || showAdds || showPause || showStop
  if (!hasRow && !composerMode && !otherModels.length) return null

  return (
    <div className="gq-orders-wrap">
      {hasRow && (
        <div className="gq-orders" role="group" aria-label="Quest controls">
          {showQuickAct && status.act && (
            <Button
              kind="main"
              size="sm"
              tip={status.next}
              onClick={() => {
                if (tell(status.act!.what, status.act!.text)) {
                  pushToast(`${status.act!.label} sent.`, { tone: "run" })
                }
              }}
            >
              {status.act.label}
            </Button>
          )}
          {showAnyway && (
            <Button kind="quiet" size="sm" tip="Skip waiting for earlier quests and start now." onClick={() => tell("anyway")}>
              Start anyway
            </Button>
          )}
          {showResume && (
            <Button kind="main" size="sm" tip="Continue from where this quest paused." onClick={() => tell("resume")}>
              Go on
            </Button>
          )}
          {showStoppedAgain && (
            <Button kind="main" size="sm" tip="Start this stopped quest again." onClick={() => tell("again")}>
              Try again
            </Button>
          )}
          {showChanges && (
            <Button
              kind="quiet"
              size="sm"
              aria-expanded={composerMode === "change"}
              tip="Tell the Leader what to adjust."
              onClick={() => onComposerMode(composerMode === "change" ? null : "change")}
            >
              Change something
            </Button>
          )}
          {showAdds && (
            <Button
              kind="quiet"
              size="sm"
              shortcut="a"
              aria-expanded={composerMode === "add"}
              tip="Add a note for the Leader and builders."
              onClick={() => onComposerMode(composerMode === "add" ? null : "add")}
            >
              Add something
            </Button>
          )}
          {showPause && (
            <Button
              kind="quiet"
              size="sm"
              tip="Pause work cleanly; you can resume any time."
              onClick={() => {
                if (tell("pause")) pushToast("Quest paused.", { tone: "wait" })
              }}
            >
              Pause
            </Button>
          )}
          {showStop && (
            <Button
              kind="danger"
              size="sm"
              asksFirst
              confirmLabel="Stop it?"
              tip="Stop this quest. Tap twice to confirm."
              onClick={() => {
                if (tell("stop")) pushToast("Quest stopped.", { tone: "bad" })
              }}
            >
              Stop
            </Button>
          )}
        </div>
      )}

      {/* Model picker when waiting for owner to choose an alternate model */}
      {otherModels.length > 0 && (
        <details className="gq-other-models" open={!status.act || undefined}>
          <summary>
            <Glyph name="down" size={13} />
            <span>Other models ({otherModels.length})</span>
          </summary>
          <div className="gq-model-grid">
            {otherModels.map(m => {
              const limited = m.until !== undefined
              const until = limited ? clock(m.until!) : undefined
              return (
                <button
                  key={m.model}
                  type="button"
                  className="gq-model-pick"
                  disabled={limited}
                  title={limited ? `${m.model} — at its limit until ${until}` : m.model}
                  onClick={e => {
                    feel("send", { el: e.currentTarget })
                    if (tell("model", m.model)) pushToast(`Switched to ${shortModel(m.model)}.`, { tone: "run" })
                  }}
                >
                  <span className="gq-model-name gk-mono">{shortModel(m.model)}</span>
                  {limited && <small className="gq-model-until">at limit until {until}</small>}
                </button>
              )
            })}
          </div>
        </details>
      )}

      {/* Inline composer (16px font so iPhone never zooms; Enter sends, Shift+Enter newline, Escape closes) */}
      {composerMode && (
        <form
          className="gq-composer"
          onSubmit={e => {
            e.preventDefault()
            const text = draft.trim()
            if (!text) return
            const what = composerMode === "change" && q.state === "asking" ? "change" : "say"
            if (tell(what, text)) {
              feel("send")
              pushToast(composerMode === "change" ? "Change sent to the Leader." : "Note added to the quest.", { tone: "done" })
              setDraft("")
              onComposerMode(null)
            }
          }}
        >
          <textarea
            ref={inputRef}
            className="gq-textarea"
            name="text"
            rows={3}
            maxLength={8000}
            value={draft}
            onChange={e => setDraft(e.target.value)}
            aria-label={composerMode === "change" ? "What to change" : "What to add"}
            placeholder={composerMode === "change" ? "What should be different?" : "What else should the Leader know or do?"}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              } else if (e.key === "Escape") {
                e.preventDefault()
                e.stopPropagation()
                onComposerMode(null)
              }
            }}
          />
          <div className="gq-composer-foot">
            <Button type="submit" kind="main" size="sm" disabled={!draft.trim()}>
              Send
            </Button>
            <Button kind="quiet" size="sm" onClick={() => onComposerMode(null)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}

// ==========================================================================
// 6. QUEST PAGE VIEW (pure, testable across every state, guest, and viewport)
// ==========================================================================

const DETAIL_TARGETS = new Set([
  "details", "why", "party", "threads", "commit", "leftover", "learned", "hardness", "timeline",
])

function parseTaskTarget(target?: string): string | undefined {
  if (!target) return undefined
  if (target.startsWith("task/")) return decodeURIComponent(target.slice(5))
  if (target.startsWith("task:")) return decodeURIComponent(target.slice(5))
  return undefined
}

export type QuestPageViewProps = {
  q?: Quest
  tasks: Task[]
  /** Optional full workspace quest & task lists for ETA model and overlap titles. */
  quests?: Quest[]
  allTasks?: Task[]
  servers?: Server[]
  hero?: Leader
  project?: Project
  room?: Room
  leaders: Leader[]
  users: User[]
  media: Media[]
  usualMap?: Usual
  titleOf?: (n: number) => string | undefined
  laterQuest?: Quest
  locked?: boolean
  guest?: boolean
  /** Optional precomputed QuestGlance (e.g. from src/web/game/glance.ts). */
  glance?: QuestGlance
  backTo: string
  backLabel: string
  backShort: string
  target?: string
  jumpSeq?: number
  now?: number
  tell: (what: string, text?: string) => boolean
  onBack?: () => void
  onRestore?: () => void
}

export function QuestPageView({
  q,
  tasks,
  quests: allQuests,
  allTasks,
  servers,
  hero,
  project,
  room,
  leaders,
  users,
  media,
  usualMap,
  titleOf,
  laterQuest,
  locked,
  guest,
  glance: providedGlance,
  backTo,
  backLabel,
  backShort,
  target,
  jumpSeq = 0,
  now: overrideNow,
  tell,
  onBack,
  onRestore,
}: QuestPageViewProps) {
  const clockNow = useClock(overrideNow ?? (q && over(q) ? (q.ended ?? q.at) : undefined))
  const headingRef = useRef<HTMLHeadingElement>(null)
  const mainRef = useRef<HTMLElement>(null)
  const scopeName = room ? room.name : project?.name ?? ""
  const goBack = onBack ?? (() => go(backTo))

  const initialTaskTarget = parseTaskTarget(target)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(() => initialTaskTarget ?? null)
  const [showDoneMap, setShowDoneMap] = useState<boolean>(() => {
    if (!initialTaskTarget) return false
    const t = tasks.find(x => x.id === initialTaskTarget)
    return t?.state === "done"
  })
  const [planOpen, setPlanOpen] = useState<boolean>(() => q?.state === "asking" || target === "plan")
  const [planTouched, setPlanTouched] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState<boolean>(() => !!(target && DETAIL_TARGETS.has(target)))
  const [composerMode, setComposerMode] = useState<"change" | "add" | null>(null)
  const [flashed, setFlashed] = useState<string>()

  // Auto-open Plan if quest enters asking state
  useEffect(() => {
    if (!planTouched && q?.state === "asking") setPlanOpen(true)
  }, [q?.state, planTouched])

  // Focus heading on initial open when not deep-linking
  useEffect(() => {
    if (!target) headingRef.current?.focus()
  }, [q?.id, !!q])

  // Real-event effects for vein fills & asks/stuck transitions (never fires on initial mount!)
  const prevStateRef = useRef<{ id: string; state: Quest["state"]; doneIds: Set<string> } | null>(null)
  useEffect(() => {
    if (!q) return
    const doneIds = new Set(tasks.filter(t => t.state === "done").map(t => t.id))
    const prev = prevStateRef.current
    prevStateRef.current = { id: q.id, state: q.state, doneIds }
    if (!prev || prev.id !== q.id) return

    // Vein filled when a task newly completes
    const newlyDone = tasks.filter(t => t.state === "done" && !prev.doneIds.has(t.id))
    if (newlyDone.length > 0) {
      triggerMoment({
        name: "vein",
        questId: q.id,
        questN: q.n,
        questTitle: q.title,
        taskN: newlyDone[0]!.n,
        count: newlyDone.length,
      })
    }
    if (q.state !== prev.state) {
      if (q.state === "asking" || q.state === "push?") {
        triggerMoment({ name: "asks", questId: q.id, questN: q.n, questTitle: q.title })
      } else if (q.state === "stuck") {
        triggerMoment({ name: "stuck", questId: q.id, questN: q.n, questTitle: q.title })
      }
    }
  }, [q?.id, q?.state, q?.n, q?.title, tasks])

  // Deep-link targets: open matching section/task, scroll into view, flash briefly
  useEffect(() => {
    if (!q || !target) return
    const taskId = parseTaskTarget(target)
    let selector = ""

    if (taskId) {
      setSelectedTaskId(taskId)
      const t = tasks.find(x => x.id === taskId)
      if (t?.state === "done") setShowDoneMap(true)
      selector = `[data-target="task:${CSS.escape(taskId)}"]`
    } else if (target === "plan") {
      setPlanOpen(true)
      setPlanTouched(true)
      selector = `[data-target="plan"]`
    } else if (DETAIL_TARGETS.has(target)) {
      setDetailsOpen(true)
      selector = `[data-target="${CSS.escape(target)}"]`
    } else {
      selector = `[data-target="${CSS.escape(target)}"]`
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const raf = requestAnimationFrame(() => {
      const root = mainRef.current
      if (!root) return
      const el = root.querySelector<HTMLElement>(selector) ?? document.getElementById(target)
      if (!el) return
      for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
        if (p instanceof HTMLDetailsElement && !p.open) p.open = true
      }
      el.scrollIntoView({ block: "center" })
      const flashKey = taskId ? `task:${taskId}` : target
      setFlashed(undefined)
      requestAnimationFrame(() => {
        setFlashed(flashKey)
        timer = setTimeout(() => setFlashed(prev => (prev === flashKey ? undefined : prev)), 2500)
      })
    })
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
    }
  }, [q?.id, target, jumpSeq])

  const jumpTo = useCallback((selector: string, openDetailsFirst?: boolean) => {
    if (openDetailsFirst) setDetailsOpen(true)
    requestAnimationFrame(() => {
      const el = mainRef.current?.querySelector<HTMLElement>(selector)
      el?.scrollIntoView({ behavior: "smooth", block: "start" })
    })
  }, [])

  const canAct = !guest && !locked && !!q

  // Keyboard shortcuts (registered into kit's ? help sheet)
  useKeys(
    [
      {
        key: "d",
        label: "Toggle developer details",
        group: "Quest",
        run: () => {
          if (guest) return false
          setDetailsOpen(v => !v)
          feel("switch")
        },
      },
      {
        key: "p",
        label: "Toggle plan",
        group: "Quest",
        run: () => {
          if (!q?.plan) return false
          setPlanOpen(v => !v)
          setPlanTouched(true)
          feel("switch")
        },
      },
      {
        key: "a",
        label: "Add a note to this quest",
        group: "Quest",
        run: () => {
          if (!canAct || !q) return false
          if (q.state === "asking" || q.state === "push?" || q.state === "stuck") {
            setComposerMode(m => (m === "change" ? null : "change"))
          } else if (busy(q) || q.state === "posted" || q.state === "paused") {
            setComposerMode(m => (m === "add" ? null : "add"))
          } else {
            return false
          }
          feel("open")
        },
      },
      {
        key: "Escape",
        label: "Close open panel or composer",
        group: "Quest",
        run: () => {
          if (composerMode) {
            setComposerMode(null)
            feel("close")
            return
          }
          if (selectedTaskId) {
            setSelectedTaskId(null)
            feel("close")
            return
          }
          return false
        },
      },
    ],
    !!q,
  )

  const computed = useMemo(() => {
    if (!q) return undefined
    const effectiveProject = locked && project ? { ...project, archived: project.archived ?? 1 } : project
    const glanceTasks = allTasks?.length
      ? (() => {
          const seen = new Set(tasks.map(t => t.id))
          return [...tasks, ...allTasks.filter(t => !seen.has(t.id))]
        })()
      : tasks
    const glance = providedGlance ?? questGlance(q, {
      tasks: glanceTasks,
      project: effectiveProject,
      quests: allQuests,
      leaders,
      servers,
      now: clockNow,
      guest: !!guest,
    })
    const status = say(q, tasks, {
      guest: !!guest,
      ask: project ? project.push === "ask" : undefined,
      live: !!project?.live,
      archived: !!locked,
      title: titleOf,
      now: clockNow,
    })
    const stepList = steps(q, tasks, clockNow)
    const parts = progressPartsOf(q, tasks)
    return { glance, status, stepList, parts }
  }, [q, tasks, allTasks, allQuests, leaders, servers, project, locked, guest, titleOf, clockNow, providedGlance])

  const timeline = useMemo(
    () => q ? buildTimeline(q, tasks, leaders, users, hero) : { items: [], legacy: false, partial: false, undatedFound: [] },
    [q, tasks, leaders, users, hero],
  )

  // Missing quest state
  if (!q || !computed) {
    return (
      <main ref={mainRef} className="gq-page" data-missing="">
        <header className="gq-topbar">
          <Button kind="quiet" size="sm" icon={<Glyph name="back" size={15} />} aria-label={backLabel} onClick={goBack}>
            {backShort}
          </Button>
          {scopeName && (
            <span className="gq-crumb">
              {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={20} />}
              <span>{scopeName}</span>
            </span>
          )}
        </header>
        <div className="gq-scroll">
          <div className="gq-missing-wrap">
            <Empty
              title="This quest is gone"
              text="It is not here any more. It may have been removed or belongs to another workspace."
              icon={<img src={mark} alt="" width={40} height={40} />}
              action={<Button kind="main" onClick={goBack}>{backLabel}</Button>}
            />
          </div>
        </div>
      </main>
    )
  }

  const { glance, status, stepList, parts } = computed
  const effectiveTone: Tone = glance.you ? "you" : glance.tone
  const showFight = shouldShowJudgeFight(q)
  const showStandaloneShots = !showFight && !!q.shots?.length

  const hasAsked = !!(q.goal || q.words?.length || q.media?.length)
  const hasPlan = !!(q.plan && (q.plan.summary || q.plan.assumed?.length || q.plan.risks?.length || q.plan.tests?.length))
  const hasShortJudge = !!(q.short?.by && q.short.by.thread !== q.judge?.thread)
  const hasThreads = !!(q.leader || q.judge || hasShortJudge)
  const hasLearned = !!(q.learned && (q.learned.memory.length > 0 || q.learned.skills.length > 0))
  const hasTimeline = timeline.items.length > 0 || timeline.undatedFound.length > 0 || timeline.partial
  const hasDevDetails = !guest && !!(
    q.why || hasThreads || q.commit || hasLeftOver(q) || hasLearned || q.plan?.hard !== undefined || hasTimeline
  )

  const handleMove = (m: Move) => {
    if (!canAct) return
    if (m.id === "change") {
      setComposerMode(cur => (cur === "change" ? null : "change"))
      return
    }
    if (m.id.startsWith("model:")) {
      const modelId = m.id.slice(6)
      if (tell("model", modelId)) pushToast(`Switched to ${m.say}.`, { tone: "run" })
      return
    }
    const text = status.act && status.act.what === m.id ? status.act.text : undefined
    if (tell(m.id, text)) {
      pushToast(`${m.say} sent.`, { tone: m.id === "stop" ? "bad" : "run" })
    }
  }

  const handleStat = (s: Stat) => {
    if (s.key === "round" || s.key === "checks") {
      if (showFight) jumpTo('[data-target="rounds"]')
      else jumpTo('[data-target="details"]', true)
    } else if (s.key === "parts") {
      jumpTo('[data-target="way"]')
    } else if (s.key === "steps") {
      jumpTo(".gq-steps-card")
    } else if (s.key === "agents") {
      if (glance.now.length > 0) jumpTo(".gk-now")
      else jumpTo('[data-target="details"]', true)
    } else {
      jumpTo('[data-target="details"]', true)
    }
  }

  const handleTry = (t: TryTarget) => {
    if (!t.url && t.place) {
      pushToast(t.place, { tone: "done" })
    }
  }

  const selectPart = (taskId: string) => {
    const t = tasks.find(x => x.id === taskId)
    if (t?.state === "done" && !showDoneMap) setShowDoneMap(true)
    setSelectedTaskId(taskId)
    requestAnimationFrame(() => {
      const el = mainRef.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(taskId)}"]`)
      el?.scrollIntoView({ behavior: "smooth", block: "center" })
    })
  }

  const planSection = hasPlan && q.plan && (
    <details
      className="gq-fold"
      data-target="plan"
      data-flash={flashed === "plan" || undefined}
      open={planOpen || undefined}
      onToggle={e => {
        const next = e.currentTarget.open
        if (next !== planOpen) {
          setPlanOpen(next)
          setPlanTouched(true)
          feel(next ? "open" : "close")
        }
      }}
    >
      <summary className="gq-fold-head">
        <span className="gq-fold-left">
          <Glyph name="down" size={14} className="gq-fold-chev" />
          <span className="gq-fold-title">Plan</span>
          {q.state === "asking" && <Tag tone="you" shape="bolt">Review</Tag>}
        </span>
        {q.plan.hard !== undefined && <Hardness value={q.plan.hard} />}
      </summary>
      <div className="gq-fold-body">
        {q.plan.summary && <Markdown text={q.plan.summary} />}
        {!!q.plan.assumed?.length && (
          <div className="gq-sub">
            <h3>Taken for granted</h3>
            <ul className="gq-list">{q.plan.assumed.map((x, i) => <li key={i}><Markdown text={x} /></li>)}</ul>
          </div>
        )}
        {!!q.plan.risks?.length && (
          <div className="gq-sub">
            <h3>Risks</h3>
            <ul className="gq-list">{q.plan.risks.map((x, i) => <li key={i}><Markdown text={x} /></li>)}</ul>
          </div>
        )}
        {!!q.plan.tests?.length && (
          <div className="gq-sub">
            <h3>Tests</h3>
            <ul className="gq-list">{q.plan.tests.map((x, i) => <li key={i}><Markdown text={x} /></li>)}</ul>
          </div>
        )}
      </div>
    </details>
  )

  return (
    <main
      ref={mainRef}
      className="gq-page"
      data-quest={q.id}
      data-state={q.state}
      data-needs={(canAct && status.needs) || undefined}
      data-guest={guest || undefined}
    >
      {/* Compact sticky top navigation bar */}
      <header className="gq-topbar">
        <Button kind="quiet" size="sm" icon={<Glyph name="back" size={15} />} aria-label={backLabel} onClick={goBack}>
          {backShort}
        </Button>
        <span className="gq-crumb">
          {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={20} />}
          <span className="gq-crumb-text">
            {scopeName}
            {scopeName && q.n !== undefined ? " · " : ""}
            {q.n !== undefined ? `Quest ${q.n}` : "Quest"}
          </span>
        </span>
        <span className="gq-top-right">
          {!guest && <span className="gq-keys-hint" aria-hidden="true"><kbd className="gk-kbd">?</kbd> Keys</span>}
        </span>
      </header>

      <div className="gq-scroll">
        <div className="gq-shell">
          {/* Archived banner (hidden from guests) */}
          {locked && !guest && (
            <Plate tone="wait" cut="sm" className="gq-archived" role="status">
              <p>This workspace is archived. Nothing runs.</p>
              <Button
                kind="main"
                size="sm"
                onClick={onRestore ?? (() => order("project", { id: q.project, archived: false }))}
              >
                Bring it back
              </Button>
            </Plate>
          )}

          {/* ==============================================================
              FIRST SIGHT (fits 390x844 without scrolling in docs/ui.md order):
              1. HUD (What it is + why + ETA + progress)
              2. You (gold plate ONLY when owner must act)
              3. Now (who is working right now)
              4. Left (at most 5 steps + ETA)
              5. Developer stats (Round, Parts, Agents, Checks, Branch, Time)
             ============================================================== */}
          <section className="gq-glance" aria-label="Quest at a glance">
            {/* 1. HUD: What it is */}
            <Plate as="header" tone={effectiveTone} cut="lg" className="gq-hud">
              <div className="gq-hud-top">
                <div className="gq-hud-badges">
                  <span className="gk-qnum">#{q.n}</span>
                  <Tag
                    tone={effectiveTone}
                    size="md"
                    pulse={effectiveTone === "run"}
                    shape={effectiveTone === "done" ? "check" : effectiveTone === "bad" ? "repair" : effectiveTone === "you" ? "bolt" : "dot"}
                  >
                    {glance.state}
                  </Tag>
                  {glance.eta && (
                    <Tip text={glance.eta.why ?? `Estimated ${formatEta(glance.eta)} until live.`} title="Estimated time">
                      <span className="gk-eta gq-eta-pill">
                        <Glyph name="clock" size={13} />
                        <span>{formatEta(glance.eta)}</span>
                      </span>
                    </Tip>
                  )}
                  {hero && (
                    <span className="gq-leader-pill">
                      <span>{hero.name}</span>
                      <span className="gk-num">Lv {hero.level}</span>
                    </span>
                  )}
                </div>

                {/* Desktop right-side ring */}
                <div className="gq-hud-ring">
                  <Ring
                    value={glance.progress}
                    parts={parts}
                    tone={effectiveTone}
                    size={52}
                    label={`${q.title} progress`}
                  />
                </div>
              </div>

              <div className="gq-hud-main">
                <SigilFrame
                  sigil={hero?.avatar}
                  kind="leader"
                  tone={effectiveTone}
                  size={44}
                  level={hero?.level}
                  active={effectiveTone === "run"}
                  vacant={!hero}
                  label={hero ? `${hero.name}, level ${hero.level}` : "No Leader yet"}
                />
                <div className="gq-hud-titles">
                  <h1 ref={headingRef} tabIndex={-1} className="gq-title">{q.title}</h1>
                  <p className="gq-gets">{glance.gets}</p>
                </div>
              </div>

              {glance.why && (
                <p className="gq-why-banner" data-tone={effectiveTone}>
                  {glance.why}
                </p>
              )}

              <Meter
                value={glance.progress}
                parts={parts}
                tone={effectiveTone}
                showPercent
                label={status.now}
              />
            </Plate>

            {/* 2. You: Gold plate, above everything else, renders NOTHING when nothing to do */}
            {canAct && glance.you && (
              <You
                text={glance.you.text}
                moves={glance.you.moves}
                onMove={handleMove}
              />
            )}

            {/* Quick controls row (Add something, Change something, Pause, Stop, Model picker, Composer) */}
            {canAct && (
              <QuestOrders
                q={q}
                status={status}
                youMoves={glance.you?.moves}
                tell={tell}
                canAct={canAct}
                composerMode={composerMode}
                onComposerMode={setComposerMode}
              />
            )}

            {/* 3 & 4. Now + Left side by side on desktop, stacked tightly on phone */}
            {(glance.now.length > 0 || glance.left.length > 0) && (
              <div className="gq-live-grid">
                {glance.now.length > 0 && (
                  <Now
                    items={glance.now}
                    now={clockNow}
                    onSelect={d => {
                      const taskMatch = /^(?:task|check)-(\d+)$/.exec(d.key)
                      const task = taskMatch
                        ? tasks.find(t => t.n === Number(taskMatch[1]))
                        : tasks.find(t => t.id === d.key || `${t.id}-check` === d.key)
                      if (task) selectPart(task.id)
                      else if (d.kind === "judge" || d.key === "short-check") jumpTo('[data-target="rounds"]')
                      else jumpTo('[data-target="details"]', true)
                    }}
                  />
                )}
                {glance.left.length > 0 && (
                  <Left
                    items={glance.left}
                    eta={glance.eta}
                    max={5}
                    onItem={l => {
                      const nMatch = /^(?:open|join)-(\d+)$/.exec(l.key)
                      const byN = nMatch ? tasks.find(t => t.n === Number(nMatch[1])) : undefined
                      if (byN) selectPart(byN.id)
                      else if (tasks.some(t => t.id === l.key)) selectPart(l.key)
                      else if (l.key.startsWith("finding-") || l.key === "step-judge" || l.key === "step-short") jumpTo('[data-target="rounds"]')
                      else if (l.key === "step-approve-plan") { setPlanOpen(true); jumpTo('[data-target="plan"]') }
                      else if (l.key === "open-more") jumpTo('[data-target="way"]')
                    }}
                  />
                )}
              </div>
            )}

            {/* 5. Developer stats strip: always in the same place, tooltips + one-tap drill-down */}
            {!guest && glance.stats.length > 0 && (
              <Stats items={glance.stats} onSelect={handleStat} />
            )}
          </section>

          {/* ==============================================================
              STRATEGY TWO-COLUMN BODY (desktop 1440px) / CLEAN STACK (phone)
             ============================================================== */}
          <div className="gq-columns">
            <div className="gq-col-main">
              {/* When waiting for Go, put open Plan directly at the top of the main column */}
              {q.state === "asking" && planSection}

              {/* The Judge's fight & live victory moment */}
              {showFight && (
                <JudgeFight
                  q={q}
                  tasks={tasks}
                  project={project}
                  room={room}
                  laterQuest={laterQuest}
                  laterHref={laterQuest ? `#${questPath(laterQuest, room)}` : undefined}
                  guest={guest}
                  canAct={canAct}
                  flashed={flashed}
                  now={clockNow}
                  tell={tell}
                  onSelectTask={selectPart}
                  onTry={handleTry}
                />
              )}

              {/* Parts map (parallel stages, folded done parts, inline proof) */}
              {tasks.length > 0 && (
                <PartsMap
                  q={q}
                  tasks={tasks}
                  guest={guest}
                  now={clockNow}
                  selectedId={selectedTaskId}
                  onSelect={setSelectedTaskId}
                  showDoneMap={showDoneMap}
                  onToggleDoneMap={() => setShowDoneMap(v => !v)}
                  flashedTaskId={flashed?.startsWith("task:") ? flashed.slice(5) : undefined}
                />
              )}

              {/* Plan (folded when not asking) */}
              {q.state !== "asking" && planSection}

              {/* What was asked */}
              {hasAsked && (
                <Plate as="section" tone="calm" cut="md" className="gq-asked" aria-label="What was asked" data-target="asked">
                  <div className="gq-sec-head">
                    <h2>What was asked</h2>
                  </div>
                  {q.goal && <div className="gq-goal"><FoldText text={q.goal} limit={320} /></div>}
                  {!!q.words?.length && (
                    <div className="gq-sub">
                      <h3>Your words</h3>
                      <FoldWords words={q.words} />
                    </div>
                  )}
                  {!!q.media?.length && (
                    <div className="gq-sub">
                      <h3>Files</h3>
                      <ul className="gq-media">
                        {q.media.map(id => <li key={id}><Attachment id={id} media={media.find(x => x.id === id)} /></li>)}
                      </ul>
                    </div>
                  )}
                </Plate>
              )}
            </div>

            {/* Secondary telemetry column (right rail on 1440px, stacked cleanly below on phone) */}
            <aside className="gq-col-side" aria-label="Quest telemetry and details">
              {/* Steps & minutes breakdown */}
              <StepBreakdown stepList={stepList} usualMap={usualMap} guest={guest} />

              {/* Builder proof pictures if JudgeFight is not shown yet */}
              {showStandaloneShots && (
                <Plate tone="calm" cut="md" className="gq-side-card">
                  <ProofShots shots={q.shots} label="Pictures" />
                </Plate>
              )}

              {/* Developer & Technical fold (closed at first, opens on Stat click, `d` key, or deep-link) */}
              {hasDevDetails && (
                <details
                  className="gq-fold gq-dev-details"
                  data-target="details"
                  open={detailsOpen || undefined}
                  onToggle={e => {
                    const next = e.currentTarget.open
                    if (next !== detailsOpen) {
                      setDetailsOpen(next)
                      feel(next ? "open" : "close")
                    }
                  }}
                >
                  <summary className="gq-fold-head">
                    <span className="gq-fold-left">
                      <Glyph name="down" size={14} className="gq-fold-chev" />
                      <span className="gq-fold-title">Developer details</span>
                    </span>
                    <kbd className="gk-kbd" aria-hidden="true">d</kbd>
                  </summary>
                  {detailsOpen && (
                    <div className="gq-fold-body gq-dev-body">
                      {q.why && (
                        <div className="gq-dev-block" data-target="why" data-flash={flashed === "why" || undefined}>
                          <h3>Raw reason</h3>
                          <div className="gq-raw-why"><Markdown text={q.why} /></div>
                        </div>
                      )}

                      {hasThreads && (
                        <div className="gq-dev-block" data-target="threads" data-flash={flashed === "threads" || undefined}>
                          <h3>Threads & servers</h3>
                          <ul className="gq-threads">
                            {q.leader && (
                              <li>
                                <b>{hero ? `Leader (${hero.name})` : "Leader"}</b>
                                <span>on {q.leader.server}</span>
                                <RunElapsed run={q.leader} now={clockNow} />
                                {q.leader.model && <code className="gk-mono" title={q.leader.model}>{formatModel(q.leader.model)}</code>}
                                {q.leader.branch && <code className="gk-mono">{q.leader.branch}</code>}
                                <ThreadLink run={q.leader} />
                              </li>
                            )}
                            {hasShortJudge && q.short?.by && (
                              <li>
                                <b>Judge{q.round > 0 ? `, round ${q.round}` : ""}</b>
                                <span>on {q.short.by.server}</span>
                                <RunElapsed run={q.short.by} now={clockNow} />
                                {q.short.by.model && <code className="gk-mono" title={q.short.by.model}>{formatModel(q.short.by.model)}</code>}
                                {q.short.by.branch && <code className="gk-mono">{q.short.by.branch}</code>}
                                <ThreadLink run={q.short.by} />
                              </li>
                            )}
                            {q.judge && (
                              <li>
                                <b>{isShortCheck(q) ? "Helper, short check" : `Judge${q.round > 0 ? `, round ${q.round}` : ""}`}</b>
                                <span>on {q.judge.server}</span>
                                <RunElapsed run={q.judge} now={clockNow} />
                                {q.judge.model && <code className="gk-mono" title={q.judge.model}>{formatModel(q.judge.model)}</code>}
                                {q.judge.branch && <code className="gk-mono">{q.judge.branch}</code>}
                                <ThreadLink run={q.judge} />
                              </li>
                            )}
                          </ul>
                        </div>
                      )}

                      {q.commit && (
                        <div className="gq-dev-block gq-commit-row" data-target="commit" data-flash={flashed === "commit" || undefined}>
                          <h3>Commit</h3>
                          <code className="gk-mono gq-commit-sha">{q.commit}</code>
                        </div>
                      )}

                      <LeftOver q={q} />

                      {hasLearned && q.learned && (
                        <div className="gq-dev-block" data-target="learned" data-flash={flashed === "learned" || undefined}>
                          <h3>What was learned</h3>
                          {q.learned.memory.length > 0 && (
                            <div className="gq-sub">
                              <h4>Memory</h4>
                              <ul className="gq-list">{q.learned.memory.map((m, i) => <li key={i}><Markdown text={m} /></li>)}</ul>
                            </div>
                          )}
                          {q.learned.skills.length > 0 && (
                            <div className="gq-sub">
                              <h4>Skills</h4>
                              <ul className="gq-skills">
                                {q.learned.skills.map((s, i) => (
                                  <li key={i}>
                                    <b>{s.name}</b>
                                    <Markdown text={s.text} />
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}

                      {q.plan?.hard !== undefined && (
                        <div className="gq-dev-block gq-hard-row" data-target="hardness" data-flash={flashed === "hardness" || undefined}>
                          <h3>Difficulty</h3>
                          <Hardness value={q.plan.hard} />
                        </div>
                      )}

                      {hasTimeline && (
                        <div className="gq-dev-block" data-target="timeline" data-flash={flashed === "timeline" || undefined}>
                          <div className="gq-sec-head">
                            <h3>Timeline</h3>
                            {timeline.legacy && <small className="gq-dim">From saved runs</small>}
                          </div>
                          {timeline.partial && <p className="gq-partial-note">{partialNote}</p>}
                          {timeline.items.length > 0 && (
                            <ol className="gq-timeline">
                              {timeline.items.map((item, i) => {
                                const prev = timeline.items[i - 1]
                                const newDay = !prev || new Date(prev.at).toDateString() !== new Date(item.at).toDateString()
                                const delta = prev ? item.at - prev.at : 0
                                return (
                                  <li key={item.key} className="gq-tl-item" data-kind={item.kind}>
                                    {newDay && <p className="gq-tl-day"><span>{day(item.at)}</span></p>}
                                    <div className="gq-tl-row">
                                      <i className="gq-tl-dot" aria-hidden="true" />
                                      <div className="gq-tl-body">
                                        <p className="gq-tl-time gk-num">
                                          <time dateTime={new Date(item.at).toISOString()}>{clock(item.at)}</time>
                                          {delta >= 1000 && <span className="gq-tl-gap">+{span(delta)}</span>}
                                          {item.server && <span className="gq-tl-srv">on {item.server}</span>}
                                        </p>
                                        <p className="gq-tl-what">{item.whyPlain && item.why ? `${item.text}:` : item.text}</p>
                                        {item.plainWhy && <p className="gq-tl-plain">{item.plainWhy}</p>}
                                        {item.why && (item.whyPlain
                                          ? <p className="gq-tl-note">{item.why}</p>
                                          : <div className="gq-tl-why"><Markdown text={item.why} /></div>)}
                                      </div>
                                    </div>
                                  </li>
                                )
                              })}
                            </ol>
                          )}
                          {timeline.legacy && timeline.undatedFound.length > 0 && (
                            <div className="gq-sub">
                              <h4>Earlier Judge rounds</h4>
                              <ul className="gq-list">{timeline.undatedFound.map((f, i) => <li key={i}><Markdown text={f} /></li>)}</ul>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </details>
              )}
            </aside>
          </div>
        </div>
      </div>

      <TipAnnouncer />
      <ToastStack />
      <KeysHelp />
    </main>
  )
}

/** Connected drop-in QuestPage matching src/web/questpage.tsx's exact props. */
export function QuestPage({ project, room, questId, target, backTo, backLabel, backShort }: {
  project?: Project
  room?: Room
  questId: string
  target?: string
  backTo: string
  backLabel: string
  backShort: string
}) {
  const live = useLive()
  const role = useRole()
  const guest = role === "guest"
  const jumpSeq = useJumpSeq()
  const allTasks = useAllTasks()
  const q = live.quest.find(x => x.id === questId && (room ? x.room === room.id : x.project === project?.id))
  const locked = useProjectArchived(q?.project)
  const tasks = useTasks(questId)
  const hero = useLeader(q?.hero)
  const questProject = project ?? (q ? live.project.find(p => p.id === q.project) : undefined)

  const usualMap = useMemo(
    () => q && !guest ? usual(live.quest, allTasks, q.project) : undefined,
    [q?.project, guest, live.quest, allTasks],
  )

  const titleOf = useMemo(() => {
    if (!q) return undefined
    const byN = new Map(live.quest.filter(x => x.project === q.project && x.n !== undefined).map(x => [x.n!, x.title]))
    return (n: number) => byN.get(n)
  }, [q?.project, live.quest])

  const laterQuest = useMemo(() => {
    if (!q || q.laterQuest === undefined) return undefined
    return live.quest.find(x => x.project === q.project && x.n === q.laterQuest)
  }, [q?.project, q?.laterQuest, live.quest])

  const tell = useCallback(
    (what: string, text?: string) => (q && !guest ? order("quest", { id: q.id, what, text }) : false),
    [q?.id, guest],
  )

  return (
    <QuestPageView
      q={q}
      tasks={tasks}
      quests={live.quest}
      allTasks={allTasks}
      servers={live.server}
      hero={hero}
      project={questProject}
      room={room}
      leaders={live.leader}
      users={live.user}
      media={live.media}
      usualMap={usualMap}
      titleOf={titleOf}
      laterQuest={laterQuest}
      locked={locked}
      guest={guest}
      backTo={backTo}
      backLabel={backLabel}
      backShort={backShort}
      target={target}
      jumpSeq={jumpSeq}
      tell={tell}
    />
  )
}

export { formatMs, questGlance }
