import { reviewed } from "../../quest-confirmation.ts"
/**
 * World: the directory of all Gods.
 * Lists each God with its workspace identity, priority order, needs/running counts,
 * search and keyboard switching.
 * Waiting decisions ("Needs you") sit on top when anything waits for you; "Since you left" stands next (first when nothing waits), then the Gods directory;
 * active agents form a quiet strip of beings.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import type { Need } from "../../needs.ts"
import type { PlanSummary } from "../../plan-draft.ts"
import type { Project, Quest, Task } from "../../types.ts"
import { isMultiRepo } from "../../repos.ts"
import { isOwner } from "../../rights.ts"
import { openAdd } from "../add-state.ts"
import { agentsLabel, liveCounts, needsLabel } from "../counts.ts"
import { feel } from "../effects/feel.ts"
import { order, useAllTasks, useLiveSlice, type State } from "../live.ts"
import { orderProjects } from "../order.ts"
import { planStatus, useUnfinishedPlans } from "../unfinished-plans.ts"
import { go, Icon, questPath, WorkspaceLogo } from "../ui.tsx"
import { innerOf } from "../where.ts"
import { Planner, PlanOpen } from "./brainstorm-open.tsx"
import { BeingArt, SvgArt } from "./art.tsx"
import { NoGod, useArtTone, Welcome } from "./gate.tsx"
import { godGlance as makeGodGlance } from "./glance.ts"
import {
  CountUp,
  Button,
  formatSince,
  pushToast,
  SigilFrame,
  useClock,
  type GodGlance,
  type Move,
  type QuestGlance,
} from "./kit.tsx"
import { angelWords, SinceYouLeft } from "./news.tsx"
import { multiRepoCountLabel, projectMatchesRepoQuery, repoSummaryTip } from "./repo-ui.ts"
import { anyUiIcon, type AnyUiIconName } from "./sigil/icons-more.ts"
import { type SigilTone } from "./sigil/icons.ts"
import "./world.css"

export { angelWords }

// ==========================================================================
// 1. SHARED ART & GLANCE HELPERS (used by world, menu, servers, search)
// ==========================================================================

export function isSameDay(at: number, now: number): boolean {
  const a = new Date(at)
  const b = new Date(now)
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

export function ArtIcon({ name, size = 16, tone }: { name: AnyUiIconName; size?: number; tone?: SigilTone }) {
  const autoTone = useArtTone()
  return (
    <span
      style={{ display: "inline-flex", width: size, height: size, flex: "none" }}
      aria-hidden="true"><SvgArt svg={anyUiIcon(name, { tone: tone ?? autoTone, size })} /></span>
  )
}

function angelQuestGlance(q: QuestGlance): QuestGlance {
  return {
    ...q,
    gets: angelWords(q.gets),
    state: angelWords(q.state),
    why: q.why ? angelWords(q.why) : undefined,
    now: q.now.map(d => ({ ...d, who: angelWords(d.who), does: angelWords(d.does) })),
    left: q.left.map(l => ({ ...l, text: angelWords(l.text), proof: l.proof ? angelWords(l.proof) : undefined })),
    done: q.done.map(l => ({ ...l, text: angelWords(l.text), proof: l.proof ? angelWords(l.proof) : undefined })),
    you: q.you
      ? {
          text: angelWords(q.you.text),
          moves: q.you.moves.map(m => ({ ...m, say: angelWords(m.say), tip: angelWords(m.tip) })),
        }
      : undefined,
    stats: q.stats.map(s => ({ ...s, name: angelWords(s.name), value: angelWords(s.value), tip: angelWords(s.tip) })),
  }
}

export function projectGodGlance(p: Project, live: State, tasks: readonly Task[], now: number): GodGlance {
  const guest = live.me?.role === "guest"
  const owner = isOwner(live.me)
  const g = makeGodGlance(p, {
    projects: live.project,
    quests: live.quest,
    tasks,
    messages: live.message,
    users: live.user,
    leaders: live.leader,
    servers: live.server,
    routines: live.routine,
    settings: live.settings[0],
    now,
    guest,
    owner,
    ...(!guest && !owner && live.me?.id ? { member: live.me.id } : {}),
  })
  return {
    ...g,
    line: angelWords(g.line),
    you: g.you.map(angelQuestGlance),
    running: g.running.map(angelQuestGlance),
    waiting: g.waiting.map(angelQuestGlance),
    lately: g.lately.map(angelQuestGlance),
    stats: g.stats.map(s => ({ ...s, name: angelWords(s.name), value: angelWords(s.value), tip: angelWords(s.tip) })),
  }
}

/**
 * Resolves the primary gold action for a waiting quest.
 * Critique #6: when a quest waits for a model choice and every allowed model is limited,
 * the primary button is the choice itself ("Choose model" -> opens quest), never "Pause".
 */
export function primaryNeedMove(quest: QuestGlance, raw?: Quest): Move {
  if (raw?.wants) {
    const modelMove = quest.you?.moves.find(m => m.id.startsWith("model:"))
    if (modelMove) return modelMove
    return {
      id: "open",
      say: "Choose model",
      tip: "Open this quest to pick a model.",
      main: true,
    }
  }
  const explicitMain = quest.you?.moves.find(m => m.main)
  if (explicitMain) return explicitMain
  const firstNonPause = quest.you?.moves.find(m => m.id !== "pause" && m.id !== "stop")
  if (firstNonPause) return firstNonPause
  return quest.you?.moves[0] ?? { id: "open", say: "Open", tip: "Open this quest." }
}

export function executeQuestMove(move: Move, quest: QuestGlance, live: State, onOpen?: (href: string) => void) {
  const q = live.quest.find(x => x.id === quest.id)
  const href = q ? questPath(q) : ""

  if (move.target) {
    (onOpen ?? go)(needRoutePath(move.target.href))
    return
  }
  if (move.id === "open" || move.id === "change") {
    if (href) (onOpen ?? go)(href)
    return
  }
  if (move.id.startsWith("model:")) {
    const model = move.id.slice(6)
    if (order("quest", { id: quest.id, what: "model", text: model })) {
      feel("send")
      pushToast(`Switched #${quest.n} to ${move.say}`, { tone: "run" })
    }
    return
  }
  const ok = q && order("quest", { id: quest.id, what: move.id, ...reviewed(q, live.project.find(p => p.id === q.project)) })
  if (ok) {
    feel("send")
    pushToast(`Sent “${move.say}” to #${quest.n} ${quest.title}`, { tone: move.id === "stop" ? "wait" : "run" })
  }
}

// ==========================================================================
// 2. GODS DIRECTORY PAGE — Accessible list of all Gods
// ==========================================================================

export type WorldProps = {
  live?: State
  tasks?: Task[]
  now?: number
  autoRedirectSingle?: boolean
  initialShowAllYou?: boolean
  initialShowAllAgents?: boolean
  onOpenGod?: (god: GodGlance) => void
  onOpenQuest?: (quest: QuestGlance, projectId: string) => void
  onMove?: (move: Move, quest: QuestGlance) => void
  onOpenServers?: () => void
  onAddWorkspace?: () => void
}

type ResumeSelection = { key: string; projectId: string; draftId: string; index?: boolean }

function planAge(updated: number, now: number): string {
  const minutes = Math.floor((now - updated) / 60_000)
  return minutes < 1 ? "just now" : formatSince(updated, updated + minutes * 60_000) + " ago"
}

type WorldNeedRow =
  | { kind: "quest"; need: Need; god: GodGlance; quest: QuestGlance; raw?: Quest }
  | { kind: "other"; need: Need; godName: string; title: string; tag: string; actionLabel: string }

function cleanNeedTitle(title: string, godName: string): string {
  const prefix = `${godName}: `
  return godName && title.startsWith(prefix) ? title.slice(prefix.length) : title
}

function needRoutePath(url: string): string {
  const hash = url.indexOf("#")
  return hash >= 0 ? url.slice(hash + 1) : innerOf(url)
}

export function World({
  live: propLive,
  tasks: propTasks,
  now: propNow,
  autoRedirectSingle = true,
  initialShowAllYou = false,
  initialShowAllAgents = false,
  onOpenGod,
  onOpenQuest,
  onMove,
  onOpenServers,
  onAddWorkspace,
}: WorldProps) {
  const liveStore = useLiveSlice(s => ({
    me: s.me, state: s.state, hellos: s.hellos,
    project: s.project, quest: s.quest, message: s.message, user: s.user,
    leader: s.leader, server: s.server, routine: s.routine, settings: s.settings,
  }))
  const tasksStore = useAllTasks()
  const live = propLive ?? (liveStore as State)
  const tasks = propTasks ?? tasksStore
  const now = useClock(propNow)
  const tone = useArtTone()
  const guest = live.me?.role === "guest"
  const owner = isOwner(live.me)

  const [showAllYou, setShowAllYou] = useState(initialShowAllYou)
  const [showAllAgents, setShowAllAgents] = useState(initialShowAllAgents)
  const [query, setQuery] = useState("")
  const [plansOpen, setPlansOpen] = useState("")
  const [resumeSelection, setResumeSelection] = useState<ResumeSelection | null>(null)
  const directory = useRef<HTMLElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const focusAfterCloseRef = useRef<ResumeSelection | null>(null)

  const allCounts = liveCounts(live, tasks, now)

  const activeProjects = useMemo(
    () => orderProjects(live),
    [live.me, live.project, live.quest, live.message, live.user],
  )
  const archivedProjects = useMemo(
    () => (guest ? [] : live.project.filter(p => p.archived).sort((a, b) => a.name.localeCompare(b.name))),
    [guest, live.project],
  )
  const { plans, contextKey, refresh, loading, error } = useUnfinishedPlans(!propLive && !(autoRedirectSingle && activeProjects.length === 1))
  const expanded = !!contextKey && plansOpen === contextKey
  const activeResume = contextKey && resumeSelection?.key === contextKey ? resumeSelection : null
  const resumeByProject = useMemo(() => {
    const map = new Map<string, PlanSummary>()
    for (const d of plans) {
      if (d.status !== "question") continue
      for (const id of d.projects) if (!map.has(id)) map.set(id, d)
    }
    return map
  }, [plans])

  useEffect(() => {
    if (propLive || typeof window === "undefined") return
    const reset = () => {
      setResumeSelection(null)
      setPlansOpen("")
      focusAfterCloseRef.current = null
    }
    reset()
    window.addEventListener("popstate", reset)
    window.addEventListener("hashchange", reset)
    return () => {
      window.removeEventListener("popstate", reset)
      window.removeEventListener("hashchange", reset)
    }
  }, [contextKey, propLive])

  useEffect(() => {
    const target = focusAfterCloseRef.current
    if (!target || target.key !== contextKey || activeResume || loading) return
    focusAfterCloseRef.current = null
    const buttons = [...(directory.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
    const button = target.index
      ? buttons.find(el => el.dataset.planEntry === target.draftId) ?? buttons.find(el => el.hasAttribute("data-plan-index"))
      : buttons.find(el => el.dataset.planResume === target.projectId)
    const next = button ?? buttons.find(el => el.dataset.god === target.projectId)
    next?.focus({ preventScroll: true })
  }, [contextKey, activeResume, loading])

  const closeResume = useCallback(() => {
    focusAfterCloseRef.current = activeResume
    setResumeSelection(null)
    refresh()
  }, [activeResume, refresh])
  const gods = useMemo(
    () => activeProjects.map(p => projectGodGlance(p, live, tasks, now)),
    [activeProjects, live, tasks, now],
  )

  // Single God: lead straight there without an extra tap.
  useEffect(() => {
    if (!autoRedirectSingle || guest) return
    if (gods.length === 1) {
      const only = gods[0]!
      if (onOpenGod) onOpenGod(only)
      else go(`w/${only.id}`, true)
    }
  }, [autoRedirectSingle, guest, gods, onOpenGod])

  const questById = useMemo(() => new Map(live.quest.map(q => [q.id, q])), [live.quest])
  const outcomes = useMemo(() => {
    const byProject = new Map<string, { live: number; stuck: boolean }>()
    for (const q of live.quest) {
      if (q.state !== "delivered" && q.state !== "stuck") continue
      const outcome = byProject.get(q.project) ?? { live: 0, stuck: false }
      if (q.state === "delivered") outcome.live++
      else outcome.stuck = true
      byProject.set(q.project, outcome)
    }
    return byProject
  }, [live.quest])
  const projectById = useMemo(() => new Map(activeProjects.map(p => [p.id, p])), [activeProjects])

  const allYou = useMemo<WorldNeedRow[]>(() => {
    const godById = new Map(gods.map(g => [g.id, g]))
    const questGlanceById = new Map<string, { god: GodGlance; quest: QuestGlance }>()
    for (const g of gods) {
      for (const q of g.you) questGlanceById.set(q.id, { god: g, quest: q })
    }
    const items: WorldNeedRow[] = []
    for (const n of allCounts.all.needs) {
      if (n.quest) {
        const hit = questGlanceById.get(n.quest)
        if (hit) {
          items.push({ kind: "quest", need: n, god: hit.god, quest: hit.quest, raw: questById.get(n.quest) })
          continue
        }
      }
      const godName = n.project ? (godById.get(n.project)?.name ?? projectById.get(n.project)?.name ?? "Ichor") : "Ichor"
      const tag = n.kind === "question" ? "Ask" : n.kind === "unread" ? "Note" : "Servers"
      const actionLabel = n.kind === "question" ? "Answer" : n.kind === "money" ? "Servers" : "Open"
      items.push({
        kind: "other",
        need: n,
        godName,
        title: cleanNeedTitle(n.title, godName),
        tag,
        actionLabel,
      })
    }
    return items
  }, [gods, allCounts.all.needs, questById, projectById])

  const allDoing = allCounts.all.agents
  const trimmedQuery = query.trim().toLowerCase()
  const filteredGods = useMemo(
    () => (trimmedQuery
      ? gods.filter(g =>
          g.name.toLowerCase().includes(trimmedQuery)
          || g.line.toLowerCase().includes(trimmedQuery)
          || (owner && projectMatchesRepoQuery(projectById.get(g.id), trimmedQuery)),
        )
      : gods),
    [gods, trimmedQuery, owner, projectById],
  )

  if (!activeProjects.length) {
    return isOwner(live.me) ? <Welcome archived={archivedProjects} onAdd={onAddWorkspace} /> : <NoGod />
  }

  const totalNeeds = allCounts.all.needsYou
  const totalRunning = allCounts.all.running
  const totalWaiting = allCounts.all.waiting

  const openGod = (g: GodGlance) => {
    if (onOpenGod) onOpenGod(g)
    else go(`w/${g.id}`)
  }

  const openQuest = (q: QuestGlance, projectId: string) => {
    if (onOpenQuest) {
      onOpenQuest(q, projectId)
      return
    }
    const raw = questById.get(q.id)
    go(raw ? questPath(raw) : `w/${projectId}/quest/${q.id}`)
  }

  const openNeedUrl = (url: string) => {
    const path = needRoutePath(url)
    if (path === "servers" && onOpenServers) onOpenServers()
    else go(path)
  }

  const handleMove = (m: Move, q: QuestGlance) => {
    if (onMove) onMove(m, q)
    else executeQuestMove(m, q, live)
  }

  const visibleYou = showAllYou ? allYou : allYou.slice(0, 3)
  const visibleAgents = showAllAgents ? allDoing : allDoing.slice(0, 6)

  const handleListKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const count = filteredGods.length
    if (!count) return
    let next = -1
    if (e.key === "ArrowDown") next = (idx + 1) % count
    else if (e.key === "ArrowUp") next = (idx - 1 + count) % count
    else if (e.key === "Home") next = 0
    else if (e.key === "End") next = count - 1
    if (next < 0) return
    e.preventDefault()
    const target = listRef.current?.querySelectorAll<HTMLButtonElement>(".wd-god-row")[next]
    target?.focus()
  }

  return (
    <div className="wd-page" data-world="true">
      {/* Short calm head (<= 64px on desktop) */}
      <header className="wd-head">
        <div className="wd-head-left">
          <h1 className="wd-head-title">All Gods</h1>
          <span className="wd-head-summary">
            {gods.length} Gods
            {totalNeeds > 0 && <> · <span className="wd-head-gold">{needsLabel(totalNeeds)}</span></>}
            {totalRunning > 0 && <> · <span className="wd-head-live">{totalRunning} running</span></>}
            {totalWaiting > 0 && <> · <span>{totalWaiting} waiting</span></>}
          </span>
        </div>
        <div className="wd-head-actions">
          <Button
            kind="quiet"
            size="sm"
            icon={<ArtIcon name="server" size={15} tone={tone} />}
            tip="Base machines, active agents and rented capacity."
            onClick={() => (onOpenServers ? onOpenServers() : go("servers"))}
          >
            Servers
          </Button>
          {isOwner(live.me) && <Button
            kind="main"
            size="sm"
            icon={<ArtIcon name="plus" size={14} tone="dark" />}
            tip="Connect a new Git repository and wake its God."
            onClick={() => (onAddWorkspace ? onAddWorkspace() : openAdd())}
          >
            Add God
          </Button>}
        </div>
      </header>

      <div className="wd-body">
        {/* 1. NEEDS YOU — Compact rows on dark ground; gold ONLY on count & action button */}
        {allYou.length > 0 && (
          <section className="wd-sec" aria-label="Needs you across all Gods">
            <div className="wd-sec-head">
              <span className="wd-sec-label">
                <span>Needs you</span>
                <span className="wd-sec-count" data-tone="you">{totalNeeds}</span>
              </span>
              {allYou.length > 3 && (
                <Button kind="quiet" size="sm" onClick={() => setShowAllYou(v => !v)}>
                  {showAllYou ? "Show fewer" : `All ${allYou.length}`}
                </Button>
              )}
            </div>
            <div className="wd-needs">
              {visibleYou.map(item => {
                if (item.kind === "quest") {
                  const { god, quest, raw } = item
                  const move = primaryNeedMove(quest, raw)
                  return (
                    <div
                      key={item.need.key}
                      className="wd-need-row"
                      data-need-kind={item.need.kind}
                      role="button"
                      tabIndex={0}
                      onClick={e => {
                        if ((e.target as Element)?.closest("button")) return
                        feel("open")
                        openQuest(quest, god.id)
                      }}
                      onKeyDown={e => {
                        if (e.target !== e.currentTarget) return
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault()
                          feel("open")
                          openQuest(quest, god.id)
                        }
                      }}
                    >
                      <span className="wd-need-num">#{quest.n}</span>
                      <span className="wd-need-main">
                        <span className="wd-need-god">{god.name}</span>
                        <span className="wd-need-title">{quest.title}</span>
                        {quest.you?.text && <span className="wd-need-why">{quest.you.text}</span>}
                      </span>
                      <span className="wd-need-act">
                        <Button
                          kind="you"
                          size="sm"
                          tip={move.tip}
                          onClick={() => handleMove(move, quest)}
                        >
                          {move.say}
                        </Button>
                      </span>
                    </div>
                  )
                }
                return (
                  <div
                    key={item.need.key}
                    className="wd-need-row"
                    data-need-kind={item.need.kind}
                    data-need-url={item.need.url}
                    role="button"
                    tabIndex={0}
                    onClick={e => {
                      if ((e.target as Element)?.closest("button")) return
                      feel("open")
                      openNeedUrl(item.need.url)
                    }}
                    onKeyDown={e => {
                      if (e.target !== e.currentTarget) return
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault()
                        feel("open")
                        openNeedUrl(item.need.url)
                      }
                    }}
                  >
                    <span className="wd-need-num">{item.tag}</span>
                    <span className="wd-need-main">
                      <span className="wd-need-god">{item.godName}</span>
                      <span className="wd-need-title">{item.title}</span>
                      {item.need.body && <span className="wd-need-why">{item.need.body}</span>}
                    </span>
                    <span className="wd-need-act">
                      <Button
                        kind="you"
                        size="sm"
                        tip={item.need.body || item.need.title}
                        onClick={() => {
                          feel("open")
                          openNeedUrl(item.need.url)
                        }}
                      >
                        {item.actionLabel}
                      </Button>
                    </span>
                  </div>
                )
              })}
            </div>
          </section>
        )}

        {/* 2. SINCE YOU LEFT — Below Needs you (or first when nothing waits) until explicit "Got it" */}
        <SinceYouLeft
          live={live}
          tasks={tasks}
          now={now}
          fromPropLive={propLive !== undefined}
          onOpenQuest={openQuest}
        />

        {/* 3. GODS DIRECTORY — Accessible list of Gods */}
        <section className="wd-sec" aria-label="Gods directory" ref={directory}>
          <div className="wd-sec-head">
            <span className="wd-sec-label">
              <Icon name="workspace" size={14} />
              <span>Gods</span>
              <span className="gk-num">{gods.length}</span>
            </span>
            {plans.length > 0 && (
              <Button data-plan-index="" size="sm" aria-expanded={expanded}
                aria-controls={expanded ? "unfinished-plans" : undefined}
                onClick={() => setPlansOpen(expanded ? "" : contextKey)}>
                Your plans ({plans.length})
              </Button>
            )}
            {isOwner(live.me) && <PlanOpen />}
          </div>

          {error && (
            <div className="wd-sec-head" role="status">
              <span>{error}</span>
              <Button size="sm" onClick={refresh}>Retry</Button>
            </div>
          )}
          {expanded && plans.length > 0 && (
            <ul id="unfinished-plans" className="wd-gods" role="list" aria-label="Your unfinished plans">
              {plans.map(plan => (
                <li key={plan.id} className="wd-god-item">
                  <Button size="sm" full className="wd-plan-entry" data-plan-entry={plan.id}
                    aria-haspopup="dialog" aria-expanded={!!activeResume?.index && activeResume.draftId === plan.id}
                    feelKind="open" onClick={() => setResumeSelection({
                      key: contextKey, projectId: plan.projects[0]!, draftId: plan.id, index: true,
                    })}>
                    <span className="wd-god-resume-text">
                      <strong>{plan.title}</strong>
                      <span className="wd-plan-detail">
                        {planStatus[plan.status]} · {plan.projects.map(id => projectById.get(id)?.name).join(", ")} · {planAge(plan.updated, now)}
                      </span>
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          )}

          {gods.length > 1 && (
            <div className="wd-search">
              <input
                type="search"
                className="wd-search-input"
                value={query}
                placeholder="Find a God"
                aria-label="Find a God"
                onChange={e => setQuery(e.currentTarget.value)}
              />
            </div>
          )}

          {filteredGods.length > 0 ? (
            <ul ref={listRef} className="wd-gods" role="list">
              {filteredGods.map((g, i) => {
                const proj = projectById.get(g.id)
                const pc = allCounts.forProject(g.id)
                const outcome = outcomes.get(g.id)
                const deliveredCount = outcome?.live ?? 0
                const hasStuck = !!outcome?.stuck
                const isWorking = pc.running > 0 || pc.agentsCount > 0
                const needsCount = pc.needsYou
                const resume = resumeByProject.get(g.id)
                return (
                  <li key={g.id} className="wd-god-item">
                    <button
                      type="button"
                      className="wd-god-row"
                      data-god={g.id}
                      data-cracked={hasStuck || undefined}
                      onClick={() => {
                        feel("open")
                        openGod(g)
                      }}
                      onKeyDown={e => handleListKeyDown(e, i)}
                    >
                      <WorkspaceLogo
                        projectId={g.id}
                        logoId={proj?.logo?.show?.id}
                        size={40}
                        surface="plate"
                        className="wd-god-logo"
                      />
                      <span className="wd-god-body">
                        <span className="wd-god-top">
                          <span className="wd-god-name">{g.name}</span>
                          {hasStuck && <span className="wd-god-flag">Stuck</span>}
                        </span>
                        <span className="wd-god-line">{g.line}</span>
                        <span className="wd-god-meta">
                          {isWorking && <span className="wd-live-spark" aria-hidden="true" />}
                          <span><CountUp value={deliveredCount} /> live</span>
                          {pc.agentsCount > 0 && <span>· {agentsLabel(pc.agentsCount)}</span>}
                          {pc.waiting > 0 && <span>· {pc.waiting} waiting</span>}
                          {owner && isMultiRepo(proj) && (
                            <span title={repoSummaryTip(proj)}>· {multiRepoCountLabel(proj)}</span>
                          )}
                        </span>
                      </span>
                      <span className="wd-god-badges">
                        {needsCount > 0 ? (
                          <span className="wd-god-badge" data-tone="you" aria-label={needsLabel(needsCount)}>
                            <CountUp value={needsCount} />
                          </span>
                        ) : pc.running > 0 ? (
                          <span className="wd-god-badge" data-tone="run" aria-label={`${pc.running} running`}>
                            <CountUp value={pc.running} />
                          </span>
                        ) : null}
                      </span>
                    </button>
                    {resume && (
                      <Button
                        kind="quiet"
                        size="sm"
                        className="wd-god-resume"
                        data-plan-resume={g.id}
                        data-plan-draft={resume.id}
                        aria-haspopup="dialog"
                        aria-expanded={!activeResume?.index && activeResume?.projectId === g.id && activeResume.draftId === resume.id}
                        aria-label={`Continue your plan for ${g.name}: ${resume.question}`}
                        feelKind="open"
                        onClick={() => setResumeSelection({ key: contextKey, projectId: g.id, draftId: resume.id })}
                      >
                        <span className="wd-god-resume-text">
                          <span className="wd-god-resume-label">Continue your plan</span>
                          <span className="wd-god-resume-question">{resume.question}</span>
                        </span>
                      </Button>
                    )}
                  </li>
                )
              })}
            </ul>
          ) : (
            <div className="wd-empty-search" role="status">
              <span>No matching Gods.</span>
              <Button kind="quiet" size="sm" onClick={() => setQuery("")}>Show all</Button>
            </div>
          )}
        </section>

        {/* 4. QUIET STRIP OF BEINGS */}
        <div className="wd-lower">
          <section className="wd-sec" aria-label="Agents at work">
            <div className="wd-sec-head">
              <span className="wd-sec-label">
                <span>Agents at work</span>
                <span className="wd-sec-count" data-tone={allDoing.length > 0 ? "run" : undefined}>
                  {allDoing.length}
                </span>
              </span>
              {allDoing.length > 6 && (
                <Button kind="quiet" size="sm" onClick={() => setShowAllAgents(v => !v)}>
                  {showAllAgents ? "Show fewer" : `All ${allDoing.length}`}
                </Button>
              )}
            </div>
            {visibleAgents.length > 0 ? (
              <div className="wd-beings">
                {visibleAgents.map(a => (
                  <button
                    key={a.key}
                    type="button"
                    className="wd-being-chip"
                    onClick={() => {
                      feel("open")
                      go(a.href)
                    }}
                  >
                    <span
                      className="wd-being-svg"
                      aria-hidden="true"
                      >{a.kind === "judge"
                        ? <SigilFrame kind="angel" size={28} />
                        : <BeingArt being={a.sigil ?? a.who} wearer={a.wearer} level={a.level ?? 1} state={"working"} theme={tone === "light" ? "light" : "dark"} size={28} />}</span>
                    <span className="wd-being-text">
                      <span className="wd-being-who">{a.who} · {a.projectName}</span>
                      <span className="wd-being-does">{a.does}</span>
                    </span>
                    <span className="wd-being-time">{formatSince(a.since, now)}</span>
                  </button>
                ))}
              </div>
            ) : (
              <p style={{ fontSize: "var(--size-2)", color: "var(--dim)" }}>No agents running right now.</p>
            )}
          </section>
        </div>
      </div>
      {activeResume && live.me && (
        <Planner
          key={`${activeResume.key}:${activeResume.projectId}:${activeResume.draftId}`}
          me={live.me}
          project={activeResume.projectId}
          resumeId={activeResume.draftId}
          close={closeResume}
        />
      )}
    </div>
  )
}
