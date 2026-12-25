/** A full page for one quest with four tabs: Quest, Agents, Changes, and Proof. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { badge, eventReason, partialNote, say, usual, type Usual } from "../status.ts"
import type { AgentRun, Happened, Leader, Media, Project, Quest, Room, Task, User } from "../types.ts"
import { AgentList } from "./agent.tsx"
import type { ChangesInitial, ChangesLoader } from "./changes.tsx"
import { Attachment } from "./chat.tsx"
import { ChangeCount, LazyChangesView } from "./diff-lazy.tsx"
import { order, useAllTasks, useLeader, useLive, useProjectArchived, useTasks } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { MainButton, NowNext, StepLine } from "./now.tsx"
import {
  agentHref,
  agentsHref,
  changesHref,
  hasLocalFileRef,
  makePlacer,
  parsePlace,
  proofHref,
  questHref,
  type PlaceFn,
  type PlaceScope,
} from "./places.ts"
import { hasLeftOver, LeftOver, Shots } from "./promises.tsx"
import { PlanProofs, ProofList } from "./proof.tsx"
import { extractRounds, JudgeRounds, Orders, Party, questPath, questScope, Way } from "./quest.tsx"
import { useJumpSeq } from "./search.tsx"
import { TaskList, type TaskChangeCount } from "./tasks.tsx"
import { clock, day, Face, folderHref, go, Icon, isShortCheck, mark, over, span, WorkspaceLogo } from "./ui.tsx"

export type QuestTab = "quest" | "agents" | "changes" | "proof"

const QUEST_TABS: readonly { id: QuestTab; label: string }[] = [
  { id: "quest", label: "Quest" },
  { id: "agents", label: "Agents" },
  { id: "changes", label: "Changes" },
  { id: "proof", label: "Proof" },
]

type TaskWithChecks = Task & { checks?: { what: string; saw: string; passed?: boolean }[] }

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

const hardWords = ["", "Trivial", "Light", "Steady", "Hard", "Heavy"]

function Hardness({ value }: { value: number }) {
  const n = Math.min(5, Math.max(1, Math.round(value)))
  return <span className="qp-hard" aria-label={`Hardness ${n} of 5: ${hardWords[n]}`}>
    <span className="qp-hard-pips" aria-hidden="true">
      {[1, 2, 3, 4, 5].map(i => <i key={i} data-on={i <= n || undefined} />)}
    </span>
    <span>{hardWords[n]} ({n}/5)</span>
  </span>
}

function FoldText({ text, limit, quote, place }: { text: string; limit: number; quote?: boolean; place?: PlaceFn }) {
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
  return <div className="qp-fold-text">
    {quote ? <blockquote>{clipped}</blockquote> : <Markdown text={clipped} place={place} />}
    {long && <button type="button" className="quiet more-btn" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      {open ? "Show less" : "Show all"}
    </button>}
  </div>
}

function FoldWords({ words }: { words: string[] }) {
  const [all, setAll] = useState(false)
  const many = words.length > 2
  const shown = all || !many ? words : words.slice(0, 2)
  return <div className="qp-words">
    {shown.map((w, i) => <FoldText key={i} text={w} limit={240} quote />)}
    {many && <button type="button" className="quiet more-btn" aria-expanded={all} onClick={() => setAll(v => !v)}>
      {all ? "Show fewer" : `Show all (${words.length})`}
    </button>}
  </div>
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
    if (n === undefined) return "A task"
    const t = taskByN.get(n)
    return t ? `Task ${n}, ${t.title}` : `Task ${n}`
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
      // Do not list low-level "step" events one by one.
      if (e.what === "step") continue
      const name = whoName(e.who)
      let text = ""
      let plainWhy: string | undefined
      let why = e.why?.trim() || undefined
      let whyPlain = false
      switch (e.what) {
        case "posted": text = "Quest posted"; break
        case "taken": text = name ? `${name} took the quest` : "A Leader took the quest"; break
        case "leader": text = name ? `${name} started planning` : "Leader started planning"; break
        case "planned": text = "Plan ready"; break
        case "go": text = "You gave the Go"; break
        case "added": text = "You added a note"; whyPlain = true; break
        case "begun": text = `${taskLabel(e.n)} began`; break
        case "check": text = e.n !== undefined ? `Helper checked task ${e.n}` : "Helper check began"; break
        case "done": text = `${taskLabel(e.n)} is done`; break
        case "again":
          text = e.who === "judge" ? "Trial by the Judge runs again"
            : e.who === "leader" ? "Leader tries again"
            : e.who === "check" ? (e.n !== undefined ? `Check of task ${e.n} tries again` : "Helper check tries again")
            : `${taskLabel(e.n)} tries again`
          plainWhy = eventReason(e, tasks)
          break
        case "lost":
          text = e.who === "leader" ? "Leader run ended without a result"
            : e.who === "judge" ? "Judge run ended without a result"
            : e.who === "check" ? (e.n !== undefined ? `Check of task ${e.n} ended without a result` : "Helper check ended without a result")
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

  // Earlier quests have no q.events: reconstruct only what is known from stored timestamps.
  const items: TimelineItem[] = []
  let seq = 0
  const push = (at: number | undefined, rank: number, kind: Happened["what"], text: string, extra?: { plainWhy?: string; why?: string; server?: string }) => {
    if (!at) return
    items.push({ key: `leg-${seq++}-${at}`, at, order: rank, kind, text, ...extra })
  }

  push(q.at, 1, "posted", "Quest posted")
  if (q.leader?.started) {
    push(q.leader.started, 2, "taken", hero ? `${hero.name} started planning` : "Leader started", { server: q.leader.server })
  }
  if (q.leader?.ended) {
    push(q.leader.ended, 3, "planned", hero ? `${hero.name} finished planning` : "Leader finished", { server: q.leader.server })
  }
  for (const t of tasks) {
    if (t.run?.started) {
      push(t.run.started, 4, "begun", `${taskLabel(t.n)} began`, { server: t.run.server })
    }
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
  if (q.judge?.started) {
    push(q.judge.started, 6, "judge", q.round > 0 ? `Trial by the Judge began, round ${q.round}` : "Trial by the Judge began", { server: q.judge.server })
  }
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

const QUEST_DETAIL_TARGETS = new Set([
  "details", "why", "way", "party", "commit", "leftover", "learned", "hardness", "timeline",
])

const PROOF_TARGETS = new Set([
  "proof", "evidence", "rounds", "shots", "checks", "later",
])

function parseTaskTarget(target?: string): string | undefined {
  if (!target) return undefined
  if (target.startsWith("task/")) {
    try { return decodeURIComponent(target.slice(5)) } catch { return target.slice(5) }
  }
  if (target.startsWith("task:")) {
    try { return decodeURIComponent(target.slice(5)) } catch { return target.slice(5) }
  }
  return undefined
}

function parseChangesTarget(
  scope: PlaceScope,
  questId: string,
  target?: string,
): { view: string; path?: string; line?: number } {
  if (!target || target === "changes") return { view: "quest" }
  const full = `${questHref(scope, questId)}/${target}`
  const parsed = parsePlace(full)
  if (parsed?.kind === "changes") {
    return { view: parsed.view, path: parsed.path, line: parsed.line }
  }
  return { view: "quest" }
}

/** Determines which of the four tabs a jump target opens. */
export function tabForTarget(target?: string, q?: Quest, hasRounds = false): QuestTab {
  if (!target) return "quest"
  if (target === "agents" || target === "threads") return "agents"
  if (target === "changes" || target.startsWith("changes/")) return "changes"
  if (PROOF_TARGETS.has(target)) return "proof"
  if (target === "result") {
    return q?.evidence?.length || q?.found?.length || hasRounds ? "proof" : "quest"
  }
  return "quest"
}

/** Synthesizes AgentRun records from a quest and its tasks when no preloaded/server list is available (for SSR/tests). */
export function synthQuestAgents(q: Quest, tasks: readonly Task[]): AgentRun[] {
  const byThread = new Map<string, AgentRun>()
  for (const a of q.agents ?? []) byThread.set(a.thread, a)
  const add = (r: { server: string; thread: string; model: string; branch?: string; started: number; ended?: number } | undefined, role: AgentRun["role"], extra: { n?: number; round?: number } = {}) => {
    if (!r?.thread || byThread.has(r.thread)) return
    byThread.set(r.thread, {
      thread: r.thread,
      role,
      ...extra,
      server: r.server,
      model: r.model,
      ...(r.branch && { branch: r.branch }),
      started: r.started,
      ...(r.ended !== undefined && { ended: r.ended }),
      state: r.ended ? "done" : q.state === "stopped" ? "stopped" : "running",
    })
  }
  add(q.leader, "leader")
  if (q.short?.by) add(q.short.by, "judge", { round: q.round })
  add(q.judge, q.short ? "short" : "judge", { round: q.round })
  for (const t of tasks) {
    add(t.run, t.role ?? "builder", { n: t.n })
    add(t.check, "check", { n: t.n })
  }
  return [...byThread.values()].sort((a, b) => a.started - b.started || a.thread.localeCompare(b.thread))
}

/** Checks whether any agent-written text on this quest contains a local file or worktree path. */
export function questHasLocalPaths(q: Quest, tasks: readonly Task[]): boolean {
  if (hasLocalFileRef(q.built) || hasLocalFileRef(q.look) || hasLocalFileRef(q.why) || hasLocalFileRef(q.goal)) return true
  if (q.plan) {
    if (hasLocalFileRef(q.plan.summary)) return true
    if (q.plan.assumed?.some(hasLocalFileRef) || q.plan.risks?.some(hasLocalFileRef) || q.plan.tests?.some(hasLocalFileRef)) return true
  }
  if (q.evidence?.some(hasLocalFileRef) || q.found?.some(hasLocalFileRef)) return true
  if (q.findings?.some(f => hasLocalFileRef(f.text))) return true
  if (q.events?.some(e => hasLocalFileRef(e.why))) return true
  if (q.learned && (q.learned.memory.some(hasLocalFileRef) || q.learned.skills.some(s => hasLocalFileRef(s.text)))) return true
  for (const t of tasks) {
    if (hasLocalFileRef(t.brief) || hasLocalFileRef(t.done_means) || hasLocalFileRef(t.why) || hasLocalFileRef(t.summary) || hasLocalFileRef(t.checked)) return true
    if (t.tried?.some(hasLocalFileRef)) return true
    const tc = (t as TaskWithChecks).checks
    if (tc?.some(c => hasLocalFileRef(c.what) || hasLocalFileRef(c.saw))) return true
  }
  return false
}

export type QuestPageViewProps = {
  q?: Quest
  tasks: Task[]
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
  backTo: string
  backLabel: string
  backShort: string
  target?: string
  jumpSeq?: number
  now?: number
  openProofKeys?: ReadonlySet<string>
  proofOutputs?: Readonly<Record<string, string>>
  tell: (what: string, text?: string) => boolean
  onBack?: () => void
  onRestore?: () => void
  onGo?: (hash: string) => void
  /** Optional preloaded agents list for Agents tab (SSR/tests). */
  agents?: readonly AgentRun[]
  loadAgents?: (questId: string, signal?: AbortSignal) => Promise<AgentRun[]>
  /** Optional preloaded changed file paths for `place` resolution (SSR/tests). */
  changedFiles?: readonly string[]
  /** Optional preloaded quest-level changes count for the short line on Quest (SSR/tests). */
  questChanges?: TaskChangeCount
  /** Optional preloaded per-task change counts (SSR/tests). */
  taskCounts?: Readonly<Record<number, TaskChangeCount>>
  loadTaskCount?: ((questId: string, taskN: number, signal?: AbortSignal) => Promise<TaskChangeCount | undefined>) | null
  /** Optional overrides for ChangesView (tests). */
  changesLoad?: Partial<ChangesLoader>
  changesInitial?: ChangesInitial
}

/** Pure quest page view with four tabs (Quest, Agents, Changes, Proof) so checks can render every state directly. */
export function QuestPageView({
  q,
  tasks,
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
  backTo,
  backLabel,
  backShort,
  target,
  jumpSeq = 0,
  now,
  openProofKeys,
  proofOutputs,
  tell,
  onBack,
  onRestore,
  onGo,
  agents,
  loadAgents,
  changedFiles,
  questChanges,
  taskCounts,
  loadTaskCount,
  changesLoad,
  changesInitial,
}: QuestPageViewProps) {
  const headingRef = useRef<HTMLHeadingElement>(null)
  const mainRef = useRef<HTMLElement>(null)
  const tabRefs = useRef<Partial<Record<QuestTab, HTMLButtonElement | null>>>({})
  const tabBaseId = useId()
  const scopeName = room ? room.name : project?.name ?? ""
  const goBack = onBack ?? (() => go(backTo))
  const navigate = useCallback((href: string) => {
    const clean = href.startsWith("#") ? href.slice(1) : href
    if (onGo) onGo(clean)
    else go(clean)
  }, [onGo])

  const rounds = useMemo(() => q ? extractRounds(q, agents) : [], [q, agents])
  const routeTab = useMemo(() => tabForTarget(target, q, rounds.length > 0), [target, q, rounds.length])
  const [localTab, setLocalTab] = useState<QuestTab>(routeTab)
  useEffect(() => { setLocalTab(routeTab) }, [routeTab, target, jumpSeq])
  const activeTab: QuestTab = onGo ? routeTab : localTab

  const initialTaskTarget = parseTaskTarget(target)
  const initialDetailsOpen = !!(target && QUEST_DETAIL_TARGETS.has(target))

  const [openTasks, setOpenTasks] = useState<Set<string>>(() => initialTaskTarget ? new Set([initialTaskTarget]) : new Set())
  const [planOpen, setPlanOpen] = useState<boolean>(() => q?.state === "asking" || target === "plan")
  const [planTouched, setPlanTouched] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState<boolean>(() => initialDetailsOpen)
  const [flashed, setFlashed] = useState<string>()

  // Open the Plan automatically if a live quest transitions into "asking" and the user hasn't explicitly toggled it.
  useEffect(() => {
    if (!planTouched && q?.state === "asking") setPlanOpen(true)
  }, [q?.state, planTouched])

  // Focus the page heading on initial open when not deep-linking to an inner target.
  useEffect(() => {
    if (!target) headingRef.current?.focus()
  }, [q?.id, !!q])

  // Open any closed Details or tab containing a search/notification target and scroll cleanly to it.
  useEffect(() => {
    if (!q || !target) return
    const taskId = parseTaskTarget(target)
    let selector = ""

    if (taskId) {
      setOpenTasks(prev => {
        if (prev.has(taskId)) return prev
        const next = new Set(prev)
        next.add(taskId)
        return next
      })
      selector = `[data-target="task:${CSS.escape(taskId)}"]`
    } else if (target === "plan") {
      setPlanOpen(true)
      setPlanTouched(true)
      selector = `[data-target="plan"]`
    } else if (target === "result") {
      selector = q.evidence?.length || q.found?.length || rounds.length
        ? `[data-target="rounds"], [data-target="evidence"]`
        : `[data-target="built"], [data-target="proof"]`
    } else if (target === "threads") {
      selector = `[data-target="threads"]`
    } else if (PROOF_TARGETS.has(target)) {
      selector = target === "proof" ? "" : `[data-target="${CSS.escape(target)}"]`
    } else if (QUEST_DETAIL_TARGETS.has(target)) {
      setDetailsOpen(true)
      selector = `[data-target="${CSS.escape(target)}"]`
    } else if (target !== "agents" && target !== "changes" && !target.startsWith("changes/")) {
      selector = `[data-target="${CSS.escape(target)}"]`
    }

    if (!selector) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const raf = requestAnimationFrame(() => {
      const root = mainRef.current
      if (!root) return
      const el = root.querySelector<HTMLElement>(selector)
        ?? (target ? document.getElementById(target) : null)
      if (!el) return
      for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
        if (p instanceof HTMLDetailsElement && !p.open) p.open = true
      }
      el.scrollIntoView({ block: "center" })
      const flashKey = taskId ? `task:${taskId}` : target
      setFlashed(undefined)
      requestAnimationFrame(() => {
        setFlashed(flashKey)
        timer = setTimeout(() => setFlashed(prev => prev === flashKey ? undefined : prev), 2500)
      })
    })
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
    }
  }, [q?.id, target, jumpSeq, activeTab])

  const toggleTask = useCallback((taskId: string, open: boolean) => {
    setOpenTasks(prev => {
      const has = prev.has(taskId)
      if (has === open) return prev
      const next = new Set(prev)
      if (open) next.add(taskId)
      else next.delete(taskId)
      return next
    })
  }, [])

  const timeline = useMemo(
    () => q ? buildTimeline(q, tasks, leaders, users, hero) : { items: [], legacy: false, partial: false, undatedFound: [] },
    [q, tasks, leaders, users, hero],
  )

  const status = useMemo(
    () => q ? say(q, tasks, {
      guest: false,
      ask: project ? project.push === "ask" : undefined,
      live: !!project?.live,
      archived: !!locked,
      title: titleOf,
      now,
    }) : undefined,
    [q, tasks, project?.push, project?.live, locked, titleOf, now],
  )

  const scope = useMemo<PlaceScope | undefined>(
    () => q ? questScope(q, room) : undefined,
    [q?.project, room?.id],
  )

  const knownThreads = useMemo(() => {
    if (!q) return new Map<string, string>()
    const m = new Map<string, string>()
    if (q.leader?.thread) m.set(q.leader.thread, hero ? `Leader ${hero.name}` : "Leader")
    if (q.short?.by?.thread) m.set(q.short.by.thread, q.round ? `Judge in round ${q.round}` : "Judge")
    if (q.judge?.thread) m.set(q.judge.thread, isShortCheck(q) ? "Short check" : q.round ? `Judge in round ${q.round}` : "Judge")
    for (const t of tasks) {
      if (t.run?.thread) m.set(t.run.thread, `Task ${t.n}`)
      if (t.check?.thread) m.set(t.check.thread, `Check of task ${t.n}`)
    }
    for (const a of agents ?? []) {
      if (a.thread && !m.has(a.thread)) m.set(a.thread, a.n !== undefined ? `Task ${a.n}` : a.role)
    }
    return m
  }, [q, tasks, hero?.name, agents])

  const knownThreadSet = useMemo(() => new Set(knownThreads.keys()), [knownThreads])

  const place = useMemo<PlaceFn | undefined>(() => {
    if (!q || !scope) return undefined
    return makePlacer({
      scope,
      questId: q.id,
      view: "quest",
      files: changedFiles,
      threads: knownThreads,
    })
  }, [q?.id, scope, changedFiles, knownThreads])

  if (!q || !status || !scope) {
    return <main ref={mainRef} className="questpage" data-missing="">
      <header className="bar-top">
        <button type="button" className="quiet qp-back" aria-label={backLabel} onClick={goBack}>
          <Icon name="back" size={16} /><span>{backShort}</span>
        </button>
        {scopeName && <span className="qp-crumb">
          {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={20} />}
          <span>{scopeName}</span>
        </span>}
      </header>
      <div className="qp-scroll">
        <div className="nothing qp-missing">
          <img src={mark} alt="" width={56} height={56} />
          <h1 ref={headingRef} tabIndex={-1}>This quest is gone</h1>
          <p>It is not here any more. It may have been removed or belongs to another workspace.</p>
          <button type="button" className="go" onClick={goBack}>{backLabel}</button>
        </div>
      </div>
    </main>
  }

  const switchTab = (next: QuestTab) => {
    setLocalTab(next)
    if (next === "quest") navigate(questHref(scope, q.id))
    else if (next === "agents") navigate(agentsHref(scope, q.id))
    else if (next === "changes") navigate(changesHref(scope, q.id, "quest"))
    else navigate(proofHref(scope, q.id))
  }

  const onTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = QUEST_TABS.findIndex(t => t.id === activeTab)
    let nextIdx = -1
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % QUEST_TABS.length
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + QUEST_TABS.length) % QUEST_TABS.length
    else if (e.key === "Home") nextIdx = 0
    else if (e.key === "End") nextIdx = QUEST_TABS.length - 1
    if (nextIdx < 0) return
    e.preventDefault()
    const nextTab = QUEST_TABS[nextIdx]!.id
    switchTab(nextTab)
    tabRefs.current[nextTab]?.focus()
  }

  const canAct = !locked
  const showNeeds = canAct && status.needs
  const delivered = q.state === "delivered"
  const beforeWork = q.state === "posted" || q.state === "planning" || q.state === "asking"
    || (q.state === "paused" && (q.before === "posted" || q.before === "planning" || q.before === "asking"))
  const showProof = !beforeWork || !!q.proofs?.length || !!q.asked?.length
  const hasDeliveredBlock = delivered && !!(q.built || q.look)
  const hasAskedBlock = !!(q.goal || q.words?.length || q.media?.length)
  const showPlanProofs = q.state === "asking" && tasks.some(t => t.role !== "scout")
  const hasPlanBlock = !!(
    (q.plan && (q.plan.summary || q.plan.assumed?.length || q.plan.risks?.length || q.plan.tests?.length))
    || showPlanProofs
  )
  const hasPassedRound = rounds.some(r => r.verdict === "passed")
  const hasStandaloneEvidence = !!q.evidence?.length && !hasPassedRound
  const hasLearnedBlock = !!(q.learned && (q.learned.memory.length > 0 || q.learned.skills.length > 0))
  const hasTimeline = timeline.items.length > 0 || timeline.undatedFound.length > 0 || timeline.partial
  const hasPartyBlock = !over(q) && (
    !!hero
    || (!!q.leader && !q.leader.ended)
    || tasks.some(t => t.state === "running" || (!!t.check && !t.check.ended))
    || isShortCheck(q)
    || (!!q.judge && !q.judge.ended)
    || q.state === "judging"
  )
  const laterFindings = (q.findings ?? []).filter(f => f.weight === "later" && f.open)
  const hasLaterBlock = laterFindings.length > 0
  const checkedTasks = tasks.filter(t => !!t.checked || !!((t as TaskWithChecks).checks?.length))
  const shotsCount = q.shots?.length ?? 0
  const checksCount = checkedTasks.reduce((sum, t) => sum + (((t as TaskWithChecks).checks?.length) || (t.checked ? 1 : 0)), 0)
  const evidenceCount = q.evidence?.length ?? 0
  const hasProof = rounds.length > 0 || hasStandaloneEvidence || hasLaterBlock || checkedTasks.length > 0 || shotsCount > 0

  const proofSummaryParts: string[] = []
  if (rounds.length > 0) proofSummaryParts.push(`${rounds.length} ${rounds.length === 1 ? "round" : "rounds"}`)
  const checkTotal = checksCount + evidenceCount
  if (checkTotal > 0) proofSummaryParts.push(`${checkTotal} ${checkTotal === 1 ? "check" : "checks"}`)
  if (shotsCount > 0) proofSummaryParts.push(`${shotsCount} ${shotsCount === 1 ? "picture" : "pictures"}`)
  if (!proofSummaryParts.length && hasLaterBlock) {
    proofSummaryParts.push(`${laterFindings.length} left`)
  }

  const hasQuestDetails = !!(
    q.why
    || tasks.length > 0
    || hasPartyBlock
    || q.commit
    || hasLeftOver(q)
    || hasLearnedBlock
    || q.plan?.hard !== undefined
    || hasTimeline
  )

  const planBlock = hasPlanBlock && (
    <details
      className="qp-section qp-fold"
      data-target="plan"
      data-flash={flashed === "plan" || undefined}
      open={planOpen || undefined}
      onToggle={e => {
        const next = e.currentTarget.open
        if (next !== planOpen) {
          setPlanOpen(next)
          setPlanTouched(true)
        }
      }}
    >
      <summary className="qp-fold-head">
        <Icon name="down" size={14} />
        <span className="qp-fold-title">Plan</span>
      </summary>
      <div className="qp-fold-body">
        {q.plan?.summary && <Markdown text={q.plan.summary} place={place} />}
        {showPlanProofs && <PlanProofs tasks={tasks} />}
        {!!q.plan?.assumed?.length && <div className="qp-sub">
          <h3>Taken for granted</h3>
          <ul className="qp-list">{q.plan.assumed.map((x, i) => <li key={i}><Markdown text={x} place={place} /></li>)}</ul>
        </div>}
        {!!q.plan?.risks?.length && <div className="qp-sub">
          <h3>Risks</h3>
          <ul className="qp-list">{q.plan.risks.map((x, i) => <li key={i}><Markdown text={x} place={place} /></li>)}</ul>
        </div>}
        {!!q.plan?.tests?.length && <div className="qp-sub">
          <h3>Tests</h3>
          <ul className="qp-list">{q.plan.tests.map((x, i) => <li key={i}><Markdown text={x} place={place} /></li>)}</ul>
        </div>}
      </div>
    </details>
  )

  const changesParsed = activeTab === "changes"
    ? parseChangesTarget(scope, q.id, target)
    : undefined

  const panelId = `${tabBaseId}-panel`
  const activeTabId = `${tabBaseId}-tab-${activeTab}`

  return <main
    ref={mainRef}
    className="questpage"
    data-quest={q.id}
    data-state={q.state}
    data-tab={activeTab}
    data-needs={showNeeds || undefined}
  >
    <header className="bar-top">
      <button type="button" className="quiet qp-back" aria-label={backLabel} onClick={goBack}>
        <Icon name="back" size={16} /><span>{backShort}</span>
      </button>
      <span className="qp-crumb">
        {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={20} />}
        <span>{scopeName}{scopeName && q.n !== undefined ? " · " : ""}{q.n !== undefined ? `Quest ${q.n}` : "Quest"}</span>
      </span>
    </header>

    <div className="qp-tabs-bar">
      <div className="qp-tabs" role="tablist" aria-label="Quest sections" onKeyDown={onTabKeyDown}>
        {QUEST_TABS.map(t => {
          const selected = activeTab === t.id
          return (
            <button
              key={t.id}
              ref={el => { tabRefs.current[t.id] = el }}
              type="button"
              role="tab"
              id={`${tabBaseId}-tab-${t.id}`}
              data-tab={t.id}
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              onClick={() => switchTab(t.id)}
            >
              <span>{t.label}</span>
            </button>
          )
        })}
      </div>
    </div>

    <div className="qp-scroll">
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={activeTabId}
        className="qp-body"
        data-wide={activeTab === "changes" || undefined}
      >
        {locked && <div className="archived-bar" role="status">
          <p>This workspace is archived. Nothing runs.</p>
          <button type="button" className="go" onClick={onRestore ?? (() => order("project", { id: q.project, archived: false }))}>Bring it back</button>
        </div>}

        {activeTab === "quest" && <>
          {/* 1. Title, number, Leader's sigil, NowNext, StepLine, MainButton, quiet other actions, built/look, and quick links to Proof & Changes */}
          <section className="qp-hero" aria-label="Quest status">
            <div className="qp-hero-inner">
              <div className="qp-head">
                <span className="face"><Face leader={hero} size={48} /></span>
                <div className="qp-id">
                  <small className="quest-sub">
                    {q.n !== undefined && <span>Quest {q.n}</span>}
                    {hero
                      ? <span>{hero.name}, Lv {hero.level}</span>
                      : q.state === "posted" ? <span>No Leader yet</span> : null}
                  </small>
                  <h1 ref={headingRef} tabIndex={-1}>{q.title}</h1>
                </div>
              </div>
              <NowNext status={status} large />

              <StepLine q={q} tasks={tasks} usualMap={usualMap} large now={now} />

              {canAct && <MainButton q={q} status={status} tell={tell} canAct={canAct} />}

              {canAct && <Orders q={q} full tell={tell} mainAction={status.act?.what} quiet />}

              <div className="qp-quick" aria-label="Changes and proof">
                <a
                  className="qp-quick-link"
                  href={changesHref(scope, q.id, "quest")}
                  onClick={e => { e.preventDefault(); switchTab("changes") }}
                >
                  <b>Changes</b>
                  {questChanges && questChanges.files > 0 ? (
                    <>
                      <span>{questChanges.files} {questChanges.files === 1 ? "file" : "files"}</span>
                      <ChangeCount added={questChanges.added} removed={questChanges.removed} />
                    </>
                  ) : null}
                </a>
                <a
                  className="qp-quick-link"
                  href={proofHref(scope, q.id)}
                  onClick={e => { e.preventDefault(); switchTab("proof") }}
                >
                  <b>Proof</b>
                  <span>{proofSummaryParts.length ? proofSummaryParts.join(" · ") : "None yet"}</span>
                </a>
                {delivered && q.planFile && (
                  <a className="qp-quick-link" href={folderHref(q.planFile)}>
                    <Icon name="folder" size={14} />
                    <span>Plan in the folder</span>
                  </a>
                )}
              </div>
            </div>
          </section>

          {/* Proof comes directly after status, step line and main button, before What was built, tasks and what was asked. */}
          {showProof && <ProofList q={q} tasks={tasks} now={now} initialOpenKeys={openProofKeys} outputs={proofOutputs} />}

          {hasDeliveredBlock && (
            <section className="qp-section qp-delivered-section" aria-label="Result">
              <div className="qp-delivered" data-target="built" data-flash={flashed === "result" || flashed === "built" || undefined}>
                {q.built && <div className="qp-built">
                  <span className="qp-kicker">What was built</span>
                  <Markdown text={q.built} place={place} />
                </div>}
                {q.look && <div className="qp-look">
                  <span className="qp-kicker">Where to look</span>
                  <Markdown text={q.look} place={place} />
                </div>}
              </div>
            </section>
          )}

          {/* When waiting for Go, put the open Plan directly below the hero so "Read the plan and press Go" leads straight into it. */}
          {q.state === "asking" && planBlock}

          {/* 2. Tasks as a checklist in plain words */}
          {tasks.length > 0 && <section className="qp-section" aria-label="Tasks">
            <h2>Tasks</h2>
            <TaskList
              q={q}
              tasks={tasks}
              now={now}
              scope={scope}
              place={place}
              openDetails={openTasks}
              onToggleDetails={toggleTask}
              flashedTaskId={flashed?.startsWith("task:") ? flashed.slice(5) : undefined}
              taskCounts={taskCounts}
              loadTaskCount={loadTaskCount}
            />
          </section>}

          {/* 3. What was asked: goal, owner's own words, attached files (long text folded) */}
          {hasAskedBlock && <section className="qp-section" aria-label="What was asked" data-target="asked" data-flash={flashed === "asked" || undefined}>
            <h2>What was asked</h2>
            {q.goal && <div className="qp-goal" data-goal-text=""><FoldText text={q.goal} limit={320} place={place} /></div>}
            {!!q.words?.length && <div className="qp-sub">
              <h3>Your words</h3>
              <FoldWords words={q.words} />
            </div>}
            {!!q.media?.length && <div className="qp-sub">
              <h3>Files</h3>
              <ul className="qp-media">
                {q.media.map(id => <li key={id}><Attachment id={id} media={media.find(x => x.id === id)} /></li>)}
              </ul>
            </div>}
          </section>}

          {/* 4. The plan: summary, taken for granted, risks, tests (folded when not waiting for Go) */}
          {q.state !== "asking" && planBlock}

          {/* 5. One "Details" for the whole quest, closed at first */}
          {hasQuestDetails && <details
            className="qp-section qp-fold qp-details"
            data-target="details"
            open={detailsOpen || undefined}
            onToggle={e => {
              const next = e.currentTarget.open
              if (next !== detailsOpen) setDetailsOpen(next)
            }}
          >
            <summary className="qp-fold-head">
              <Icon name="down" size={14} />
              <span className="qp-fold-title">Details</span>
            </summary>
            <div className="qp-details-body">
              {q.why && <div className="qp-detail-block" data-target="why" data-flash={flashed === "why" || undefined}>
                <h3>Raw reason</h3>
                <div className="why qp-why"><Markdown text={q.why} place={place} /></div>
              </div>}

              {tasks.length > 0 && <Way tasks={tasks} state={q.state} q={q} large />}

              {hasPartyBlock && <Party q={q} tasks={tasks} hero={hero} large now={now} scope={scope} />}

              {q.commit && <div className="qp-detail-block qp-commit" data-target="commit" data-flash={flashed === "commit" || undefined}>
                <span className="qp-kicker">Commit</span>
                <a className="qp-commit-link" href={changesHref(scope, q.id, "quest")}><code>{q.commit}</code></a>
              </div>}

              <LeftOver q={q} scope={scope} knownThreads={knownThreadSet} />

              {hasLearnedBlock && q.learned && <div className="qp-detail-block" data-target="learned" data-flash={flashed === "learned" || undefined}>
                <h3>What was learned</h3>
                {q.learned.memory.length > 0 && <div className="qp-sub">
                  <h4>Memory</h4>
                  <ul className="qp-list">{q.learned.memory.map((m, i) => <li key={i}><Markdown text={m} place={place} /></li>)}</ul>
                </div>}
                {q.learned.skills.length > 0 && <div className="qp-sub">
                  <h4>Skills</h4>
                  <ul className="qp-skills">
                    {q.learned.skills.map((s, i) => <li key={i}>
                      <b>{s.name}</b>
                      <Markdown text={s.text} place={place} />
                    </li>)}
                  </ul>
                </div>}
              </div>}

              {q.plan?.hard !== undefined && <div className="qp-detail-block qp-hard-row" data-target="hardness" data-flash={flashed === "hardness" || undefined}>
                <span className="qp-kicker">Difficulty</span>
                <Hardness value={q.plan.hard} />
              </div>}

              {hasTimeline && <div className="qp-detail-block" data-target="timeline" data-flash={flashed === "timeline" || undefined}>
                <div className="qp-section-head">
                  <h3>Time line</h3>
                  {timeline.legacy && <small>From saved runs</small>}
                </div>
                {timeline.partial && <p className="qp-partial-note">{partialNote}</p>}
                {timeline.items.length > 0 && <ol className="timeline">
                  {timeline.items.map((item, i) => {
                    const prev = timeline.items[i - 1]
                    const newDay = !prev || new Date(prev.at).toDateString() !== new Date(item.at).toDateString()
                    const delta = prev ? item.at - prev.at : 0
                    return <li key={item.key} className="timeline-item" data-kind={item.kind}>
                      {newDay && <p className="timeline-day"><span>{day(item.at)}</span></p>}
                      <div className="timeline-row">
                        <i className="timeline-dot" aria-hidden="true" />
                        <div className="timeline-body">
                          <p className="timeline-time">
                            <time dateTime={new Date(item.at).toISOString()}>{clock(item.at)}</time>
                            {delta >= 1000 && <span className="timeline-gap">+{span(delta)}</span>}
                            {item.server && <span className="timeline-srv">on {item.server}</span>}
                          </p>
                          <p className="timeline-what">{item.whyPlain && item.why ? `${item.text}:` : item.text}</p>
                          {item.plainWhy && <p className="timeline-plain">{item.plainWhy}</p>}
                          {item.why && (item.whyPlain
                            ? <p className="timeline-note">{item.why}</p>
                            : <div className="timeline-why"><Markdown text={item.why} place={place} /></div>)}
                        </div>
                      </div>
                    </li>
                  })}
                </ol>}
                {timeline.legacy && timeline.undatedFound.length > 0 && <div className="qp-sub">
                  <h4>Earlier Judge rounds</h4>
                  <ul className="qp-list">{timeline.undatedFound.map((f, i) => <li key={i}><Markdown text={f} place={place} /></li>)}</ul>
                </div>}
              </div>}
            </div>
          </details>}
        </>}

        {activeTab === "agents" && (
          <section
            className="qp-section qp-agents-tab"
            aria-label="Agents"
            data-target="threads"
            data-flash={flashed === "threads" || undefined}
          >
            <div className="qp-section-head">
              <h2>Agents</h2>
              <small>{q.title}</small>
            </div>
            <AgentList
              questId={q.id}
              agents={agents}
              tasks={tasks}
              hero={hero}
              scope={scope}
              now={now}
              loadAgents={loadAgents}
            />
          </section>
        )}

        {activeTab === "changes" && changesParsed && (
          <section className="qp-changes-tab" aria-label="Changes">
            <LazyChangesView
              questId={q.id}
              view={changesParsed.view}
              path={changesParsed.path}
              line={changesParsed.line}
              onPlace={(nextView, nextPath) => navigate(changesHref(scope, q.id, nextView, nextPath))}
              now={now}
              load={changesLoad}
              initial={changesInitial}
            />
          </section>
        )}

        {activeTab === "proof" && (
          <div className="qp-proof-tab">
            {!hasProof && (
              <section className="qp-section qp-proof-empty">
                <p className="dim">No proof yet. Checks, Judge rounds and pictures appear here as the quest runs.</p>
              </section>
            )}

            {rounds.length > 0 && (
              <section
                className="qp-section"
                aria-label="Judge rounds"
                data-flash={flashed === "rounds" || flashed === "result" || undefined}
              >
                <JudgeRounds
                  q={q}
                  large
                  showReasons
                  showEvidence
                  now={now}
                  scope={scope}
                  place={place}
                  agents={agents}
                />
              </section>
            )}

            {hasStandaloneEvidence && (
              <section
                className="qp-section"
                aria-label="What the Judge saw"
                data-target="evidence"
                data-flash={flashed === "evidence" || flashed === "result" || undefined}
              >
                <h2>What the Judge saw</h2>
                <ul className="qp-list">{q.evidence!.map((ev, i) => <li key={i}><Markdown text={ev} place={place} /></li>)}</ul>
              </section>
            )}

            {checkedTasks.length > 0 && (
              <section
                className="qp-section"
                aria-label="Commands and checks"
                data-target="checks"
                data-flash={flashed === "checks" || undefined}
              >
                <h2>Commands and checks</h2>
                <ol className="qp-proof-checks">
                  {checkedTasks.map(t => {
                    const tc = (t as TaskWithChecks).checks
                    const independent = !!t.checked && !t.checked.startsWith("Nobody else checked it")
                    return (
                      <li key={t.id} className="qp-proof-check">
                        <div className="qp-proof-check-head">
                          <b>Task {t.n}: {t.title}</b>
                          <div className="qp-proof-check-links">
                            {t.check?.thread && <a className="agent-open" href={agentHref(scope, q.id, t.check.thread)}>Open the check</a>}
                            {!t.check?.thread && t.run?.thread && <a className="agent-open" href={agentHref(scope, q.id, t.run.thread)}>Open</a>}
                          </div>
                        </div>
                        {t.checked && (
                          <div className="task-checked">
                            {independent && <span className="checked-tag">Checked</span>}
                            <Markdown text={t.checked} place={place} />
                          </div>
                        )}
                        {!!tc?.length && (
                          <ul className="qp-proof-cmds">
                            {tc.map((c, idx) => (
                              <li key={idx} className="qp-proof-cmd">
                                <div className="qp-proof-cmd-what"><Markdown text={c.what} place={place} /></div>
                                {c.saw && <div className="qp-proof-cmd-saw"><Markdown text={c.saw} place={place} /></div>}
                              </li>
                            ))}
                          </ul>
                        )}
                      </li>
                    )
                  })}
                </ol>
              </section>
            )}

            {hasLaterBlock && (
              <section
                className="qp-section"
                aria-label="Small things left"
                data-target="later"
                data-flash={flashed === "later" || undefined}
              >
                <h2>Small things left</h2>
                <ul className="qp-list">{laterFindings.map(f => <li key={f.n}><Markdown text={f.text} place={place} /></li>)}</ul>
                {canAct && (q.state === "going" || q.state === "delivered") && q.laterQuest === undefined && (
                  <div className="orders">
                    <button type="button" onClick={() => tell("later")}>Make a quest of it</button>
                  </div>
                )}
                {q.laterQuest !== undefined && (
                  <p className="dim">
                    {laterQuest
                      ? <>Made into <a href={`#${questPath(laterQuest, room)}`}>Quest {q.laterQuest}</a>.</>
                      : <>Made into Quest {q.laterQuest}.</>}
                  </p>
                )}
              </section>
            )}

            {shotsCount > 0 && (
              <section
                className="qp-section"
                aria-label="Pictures"
                data-target="shots"
                data-flash={flashed === "shots" || undefined}
              >
                <Shots shots={q.shots} />
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  </main>
}

// Per-quest cache for quest-level changes summary (files + line counts) to avoid repeat Git reads across tab switches.
const questSummaryCache = new Map<string, { files: string[]; count: TaskChangeCount }>()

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
  const jumpSeq = useJumpSeq()
  const allTasks = useAllTasks()
  const q = live.quest.find(x => x.id === questId && (room ? x.room === room.id : x.project === project?.id))
  const locked = useProjectArchived(q?.project)
  const tasks = useTasks(questId)
  const hero = useLeader(q?.hero)
  const questProject = project ?? (q ? live.project.find(p => p.id === q.project) : undefined)

  const usualMap = useMemo(
    () => q ? usual(live.quest, allTasks, q.project) : undefined,
    [q?.project, live.quest, allTasks],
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
    (what: string, text?: string) => q ? order("quest", { id: q.id, what, text }) : false,
    [q?.id],
  )

  const summaryKey = q ? `${q.id}:${q.state}:${q.commit ?? ""}:${tasks.map(t => t.commit ?? "").join(",")}` : ""
  const [summaryInfo, setSummaryInfo] = useState<{ files: string[]; count: TaskChangeCount } | undefined>(() =>
    summaryKey ? questSummaryCache.get(summaryKey) : undefined,
  )

  const needsFilesForPlace = useMemo(() => q ? questHasLocalPaths(q, tasks) : false, [q, tasks])
  const hasLikelyChanges = useMemo(
    () => !!(q && (q.commit || tasks.some(t => t.commit || t.run?.branch))),
    [q, tasks],
  )

  // Load quest-level summary once when the quest has local paths in agent text or has changes for the Quest count line.
  useEffect(() => {
    if (!q || !summaryKey) return
    const cached = questSummaryCache.get(summaryKey)
    if (cached) {
      setSummaryInfo(cached)
      return
    }
    if (!needsFilesForPlace && !hasLikelyChanges) {
      setSummaryInfo(undefined)
      return
    }
    const ac = new AbortController()
    fetch(`/changes/${encodeURIComponent(q.id)}/quest`, { signal: ac.signal, credentials: "same-origin", cache: "no-store" })
      .then(async res => {
        if (!res.ok || ac.signal.aborted) return
        const data = await res.json() as { files?: { path: string }[]; total?: number; added?: number; removed?: number }
        if (ac.signal.aborted) return
        const paths = Array.isArray(data.files) ? data.files.map(f => f.path) : []
        const info = {
          files: paths,
          count: {
            files: typeof data.total === "number" ? data.total : paths.length,
            added: typeof data.added === "number" ? data.added : 0,
            removed: typeof data.removed === "number" ? data.removed : 0,
          },
        }
        questSummaryCache.set(summaryKey, info)
        setSummaryInfo(info)
      })
      .catch(() => {})
    return () => ac.abort()
  }, [q?.id, summaryKey, needsFilesForPlace, hasLikelyChanges])

  return <QuestPageView
    q={q}
    tasks={tasks}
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
    backTo={backTo}
    backLabel={backLabel}
    backShort={backShort}
    target={target}
    jumpSeq={jumpSeq}
    tell={tell}
    onGo={go}
    changedFiles={needsFilesForPlace ? summaryInfo?.files : undefined}
    questChanges={summaryInfo?.count}
  />
}
