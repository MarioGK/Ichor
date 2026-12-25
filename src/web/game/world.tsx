/**
 * World: the map of all Gods.
 * Each God stands as a Citadel on an engraved atlas ground (stage by delivered count,
 * cracked when stuck, night-lit windows when agents are at work).
 * Needs stand on top as compact rows where ONLY the action button is gold;
 * active agents form a quiet strip of beings; today's wins appear as small relics.
 */
import { useEffect, useMemo, useState } from "react"
import { needsYou } from "../../status.ts"
import type { Project, Quest, Room, Task } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { order, useAllTasks, useLive, type State } from "../live.ts"
import { shortModel } from "../promises.tsx"
import { questPath } from "../quest.tsx"
import { clock, go, over } from "../ui.tsx"
import { NoRooms, useArtTone, Welcome } from "./gate.tsx"
import { godGlance as makeGodGlance, questGlance as makeQuestGlance } from "./glance.ts"
import {
  Button,
  formatSince,
  pushToast,
  useClock,
  type Doing,
  type GodGlance,
  type Move,
  type QuestGlance,
} from "./kit.tsx"
import { beingSvg } from "./sigil/being.ts"
import { anyUiIcon, type AnyUiIconName } from "./sigil/icons-more.ts"
import { type SigilTone } from "./sigil/icons.ts"
import { relic, type RelicCore, type RelicCrown, type RelicMetal, type RelicSize } from "./sigil/relics.ts"
import { citadel, mapGround, type CitadelStage, type CitadelState } from "./sigil/world.ts"
import "./world.css"

// ==========================================================================
// 1. SHARED ART & GLANCE HELPERS (used by world, menu, servers, search)
// ==========================================================================

export function isSameDay(at: number, now: number): boolean {
  const a = new Date(at)
  const b = new Date(now)
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

export function hashStr(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return Math.abs(h)
}

export function godSigilNumber(id: string): number {
  return (hashStr(id) % 12) + 1
}

export function citadelStageFor(deliveredCount: number): CitadelStage {
  if (deliveredCount >= 25) return 8
  if (deliveredCount >= 16) return 7
  if (deliveredCount >= 10) return 6
  if (deliveredCount >= 6) return 5
  if (deliveredCount >= 4) return 4
  if (deliveredCount >= 2) return 3
  if (deliveredCount >= 1) return 2
  return 1
}

export function relicCoreForQuest(q: Pick<Quest, "title" | "goal">): RelicCore {
  const s = `${q.title} ${q.goal}`.toLowerCase()
  if (/fix|repair|bug|crash|recover|retry|timeout|heal/.test(s)) return "repair"
  if (/fast|speed|perf|compress|cache|latency|index|throughput/.test(s)) return "speed"
  if (/auth|safe|security|secret|lock|permission|sign/.test(s)) return "safety"
  if (/sound|audio|voice|chime|mic/.test(s)) return "sound"
  if (/icon|logo|image|picture|sigil|art|theme|dark|light|contrast/.test(s)) return "pictures"
  if (/room|guest|invite|member|team|share/.test(s)) return "people"
  if (/search|data|store|draft|sync|backup|filter|export/.test(s)) return "data"
  if (/copy|word|note|doc|text|label|summary/.test(s)) return "words"
  if (/page|layout|board|tab|scroll|menu|phone|mobile|safari|view/.test(s)) return "pages"
  return "engine"
}

export function relicSvgForQuest(q: Pick<Quest, "id" | "n" | "title" | "goal" | "round" | "files">, tone: SigilTone, sizePx = 30): string {
  const core = relicCoreForQuest(q)
  const fileCount = q.files?.length ?? 0
  const relicSize: RelicSize = fileCount >= 8 ? "large" : fileCount >= 3 ? "medium" : "small"
  const crown: RelicCrown = (q.round ?? 1) <= 1 ? "first-try" : "none"
  const metal: RelicMetal = (q.round ?? 1) <= 1 ? "silver" : "steel"
  return relic({ core, size: relicSize, crown, metal }, { tone, size: sizePx })
}

export function ArtIcon({ name, size = 16, tone }: { name: AnyUiIconName; size?: number; tone?: SigilTone }) {
  const autoTone = useArtTone()
  return (
    <span
      style={{ display: "inline-flex", width: size, height: size, flex: "none" }}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: anyUiIcon(name, { tone: tone ?? autoTone, size }) }}
    />
  )
}

/** Replaces user-facing "Judge"/"Judging" copy with "Angel" / "With the Angel" (code & data keys stay). */
export function angelWords(text: string): string {
  if (!/judg/i.test(text)) return text
  return text
    .replace(/\bJudging\b/g, "With the Angel")
    .replace(/\bjudging\b/g, "with the Angel")
    .replace(/\bJudge,\s*round\s+(\d+)/g, "With the Angel, round $1")
    .replace(/\bJudged\b/g, "Checked by the Angel")
    .replace(/\bjudged\b/g, "checked by the Angel")
    .replace(/\bJudge\b/g, "Angel")
    .replace(/\bjudge\b/g, "Angel")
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
  const g = makeGodGlance(p, {
    quests: live.quest,
    tasks,
    leaders: live.leader,
    servers: live.server,
    now,
    guest: live.me?.role === "guest",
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

export type ActiveDoingEntry = Doing & {
  projectId: string
  projectName: string
  questId?: string
  questN?: number
  roomId?: string
  level?: number
  href: string
}

/** Every live agent across all active Gods, rooms, quests, and tasks. */
export function activeDoingAll(live: State, tasks: readonly Task[], now = Date.now()): ActiveDoingEntry[] {
  const out: ActiveDoingEntry[] = []
  const projectMap = new Map(live.project.map(p => [p.id, p]))
  const leaderMap = new Map(live.leader.map(l => [l.id, l]))
  const activeProjects = live.project.filter(p => !p.archived)

  for (const p of activeProjects) {
    if (p.god && !p.god.ended) {
      out.push({
        key: `god:${p.id}`,
        who: p.name,
        sigil: godSigilNumber(p.id),
        kind: "ichor",
        does: `${p.name}'s God is answering`,
        since: p.god.started,
        model: shortModel(p.god.model),
        server: p.god.server,
        projectId: p.id,
        projectName: p.name,
        level: 5,
        href: `w/${p.id}`,
      })
    }
    for (const [roomId, run] of Object.entries(p.halls ?? {})) {
      if (run.ended) continue
      const room = live.room.find(r => r.id === roomId)
      out.push({
        key: `hall:${p.id}:${roomId}`,
        who: p.name,
        sigil: godSigilNumber(p.id),
        kind: "ichor",
        does: `Reading ${room?.name ?? "room"}`,
        since: run.started,
        model: shortModel(run.model),
        server: run.server,
        projectId: p.id,
        projectName: p.name,
        roomId,
        level: 4,
        href: `r/${roomId}`,
      })
    }
  }

  const tasksByQuest = new Map<string, Task[]>()
  for (const t of tasks) {
    let arr = tasksByQuest.get(t.quest)
    if (!arr) tasksByQuest.set(t.quest, arr = [])
    arr.push(t)
  }

  for (const q of live.quest) {
    const p = projectMap.get(q.project)
    if (!p || p.archived || over(q)) continue
    const qTasks = tasksByQuest.get(q.id) ?? []
    const g = makeQuestGlance(q, {
      tasks: qTasks,
      project: p,
      quests: live.quest,
      leaders: live.leader,
      servers: live.server,
      now,
      guest: live.me?.role === "guest",
    })
    if (!g.now.length) continue
    const r = q.room ? live.room.find(x => x.id === q.room) : undefined
    const href = questPath(q, r)
    const hero = q.hero ? leaderMap.get(q.hero) : undefined
    for (const d of g.now) {
      out.push({
        ...d,
        who: angelWords(d.who),
        does: angelWords(d.does),
        projectId: p.id,
        projectName: p.name,
        questId: q.id,
        questN: q.n,
        roomId: q.room,
        level: hero?.level ?? 1,
        href,
      })
    }
  }

  return out.sort((a, b) => a.since - b.since)
}

export function sortGods(gods: readonly GodGlance[]): GodGlance[] {
  return [...gods].sort((a, b) => {
    if ((b.you.length > 0 ? 1 : 0) !== (a.you.length > 0 ? 1 : 0)) return b.you.length - a.you.length
    if (b.you.length !== a.you.length) return b.you.length - a.you.length
    if (b.running.length !== a.running.length) return b.running.length - a.running.length
    if (b.waiting.length !== a.waiting.length) return b.waiting.length - a.waiting.length
    return a.name.localeCompare(b.name)
  })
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
  const r = q?.room ? live.room.find(x => x.id === q.room) : undefined
  const href = q ? questPath(q, r) : ""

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
  const ok = order("quest", { id: quest.id, what: move.id })
  if (ok) {
    feel("send")
    pushToast(`Sent “${move.say}” to #${quest.n} ${quest.title}`, { tone: move.id === "stop" ? "wait" : "run" })
  }
}

// ==========================================================================
// 2. WORLD MAP PAGE — Citadels on Engraved Ground
// ==========================================================================

export type WorldProps = {
  live?: State
  tasks?: Task[]
  now?: number
  autoRedirectSingle?: boolean
  onOpenGod?: (god: GodGlance) => void
  onOpenQuest?: (quest: QuestGlance, projectId: string) => void
  onMove?: (move: Move, quest: QuestGlance) => void
  onOpenServers?: () => void
  onAddWorkspace?: () => void
  onOpenRoom?: (room: Room) => void
}

export function World({
  live: propLive,
  tasks: propTasks,
  now: propNow,
  autoRedirectSingle = true,
  onOpenGod,
  onOpenQuest,
  onMove,
  onOpenServers,
  onAddWorkspace,
  onOpenRoom,
}: WorldProps) {
  const liveStore = useLive()
  const tasksStore = useAllTasks()
  const live = propLive ?? liveStore
  const tasks = propTasks ?? tasksStore
  const now = useClock(propNow)
  const tone = useArtTone()
  const guest = live.me?.role === "guest"

  const [showAllYou, setShowAllYou] = useState(false)
  const [showAllAgents, setShowAllAgents] = useState(false)

  const activeProjects = useMemo(
    () => (guest ? [] : live.project.filter(p => !p.archived)),
    [guest, live.project],
  )
  const archivedProjects = useMemo(
    () => (guest ? [] : live.project.filter(p => p.archived).sort((a, b) => a.name.localeCompare(b.name))),
    [guest, live.project],
  )
  const activeRooms = useMemo(
    () => live.room.filter(r => !r.archived).sort((a, b) => a.name.localeCompare(b.name)),
    [live.room],
  )

  const gods = useMemo(
    () => sortGods(activeProjects.map(p => projectGodGlance(p, live, tasks, now))),
    [activeProjects, live, tasks, now],
  )

  // Single God: lead straight there without an extra tap.
  useEffect(() => {
    if (!autoRedirectSingle || guest) return
    if (gods.length === 1 && activeRooms.length === 0) {
      const only = gods[0]!
      if (onOpenGod) onOpenGod(only)
      else go(`w/${only.id}`)
    }
  }, [autoRedirectSingle, guest, gods, activeRooms.length, onOpenGod])

  const questById = useMemo(() => new Map(live.quest.map(q => [q.id, q])), [live.quest])
  const projectById = useMemo(() => new Map(activeProjects.map(p => [p.id, p])), [activeProjects])

  const allYou = useMemo(() => {
    const items: { god: GodGlance; quest: QuestGlance; raw?: Quest }[] = []
    for (const g of gods) {
      for (const q of g.you) items.push({ god: g, quest: q, raw: questById.get(q.id) })
    }
    return items
  }, [gods, questById])

  const allDoing = useMemo(() => activeDoingAll(live, tasks, now), [live, tasks, now])

  const deliveredToday = useMemo(() => {
    const activeIds = new Set(activeProjects.map(p => p.id))
    const glanceById = new Map<string, QuestGlance>()
    for (const g of gods) for (const q of g.lately) glanceById.set(q.id, q)
    return live.quest
      .filter(q => activeIds.has(q.project) && q.state === "delivered" && isSameDay(q.ended ?? q.at, now))
      .sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at))
      .map(q => {
        const p = projectById.get(q.project)!
        const glance =
          glanceById.get(q.id) ??
          makeQuestGlance(q, {
            tasks: tasks.filter(t => t.quest === q.id),
            project: p,
            quests: live.quest,
            leaders: live.leader,
            servers: live.server,
            now,
          })
        return { quest: q, project: p, glance }
      })
  }, [activeProjects, gods, live, projectById, tasks, now])

  if (guest) {
    if (!activeRooms.length) return <NoRooms />
    return (
      <div className="wd-page">
        <header className="wd-head">
          <div className="wd-head-left">
            <h1 className="wd-head-title">Your rooms</h1>
            <span className="wd-head-summary">{activeRooms.length} shared {activeRooms.length === 1 ? "room" : "rooms"}</span>
          </div>
        </header>
        <div className="wd-body">
          <section className="wd-sec" aria-label="Rooms">
            <div className="wd-rooms">
              {activeRooms.map(r => (
                <button
                  key={r.id}
                  type="button"
                  className="wd-room-row"
                  onClick={() => {
                    feel("open")
                    if (onOpenRoom) onOpenRoom(r)
                    else go(`r/${r.id}`)
                  }}
                >
                  <ArtIcon name="room" size={20} tone={tone} />
                  <span className="wd-room-body">
                    <b>{r.name}</b>
                    <small>{r.gods.length} {r.gods.length === 1 ? "God" : "Gods"} inside</small>
                  </span>
                  <ArtIcon name="next" size={14} tone={tone} />
                </button>
              ))}
            </div>
          </section>
        </div>
      </div>
    )
  }

  if (!activeProjects.length) {
    return <Welcome archived={archivedProjects} />
  }

  const totalRunning = gods.reduce((n, g) => n + g.running.length, 0)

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
    const room = raw?.room ? live.room.find(r => r.id === raw.room) : undefined
    go(raw ? questPath(raw, room) : `w/${projectId}/quest/${q.id}`)
  }

  const handleMove = (m: Move, q: QuestGlance) => {
    if (onMove) onMove(m, q)
    else executeQuestMove(m, q, live)
  }

  const visibleYou = showAllYou ? allYou : allYou.slice(0, 3)
  const visibleAgents = showAllAgents ? allDoing : allDoing.slice(0, 6)

  return (
    <div className="wd-page" data-world="true">
      {/* Short calm head (<= 64px on desktop) */}
      <header className="wd-head">
        <div className="wd-head-left">
          <h1 className="wd-head-title">All Gods</h1>
          <span className="wd-head-summary">
            {gods.length} Gods
            {allYou.length > 0 && <> · <span className="wd-head-gold">{allYou.length} need you</span></>}
            {totalRunning > 0 && <> · <span className="wd-head-live">{totalRunning} building</span></>}
            {deliveredToday.length > 0 && <> · {deliveredToday.length} live today</>}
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
          <Button
            kind="main"
            size="sm"
            icon={<ArtIcon name="plus" size={14} tone="dark" />}
            tip="Connect a new Git repository and wake its God."
            onClick={() => (onAddWorkspace ? onAddWorkspace() : go("settings/add"))}
          >
            Add God
          </Button>
        </div>
      </header>

      <div className="wd-body">
        {/* 1. NEEDS YOU — Compact rows on dark ground; gold ONLY on count & action button */}
        {allYou.length > 0 && (
          <section className="wd-sec" aria-label="Needs you across all Gods">
            <div className="wd-sec-head">
              <span className="wd-sec-label">
                <span>Needs you</span>
                <span className="wd-sec-count" data-tone="you">{allYou.length}</span>
              </span>
              {allYou.length > 3 && (
                <Button kind="quiet" size="sm" onClick={() => setShowAllYou(v => !v)}>
                  {showAllYou ? "Show fewer" : `All ${allYou.length}`}
                </Button>
              )}
            </div>
            <div className="wd-needs">
              {visibleYou.map(({ god, quest, raw }) => {
                const move = primaryNeedMove(quest, raw)
                return (
                  <div
                    key={quest.id}
                    className="wd-need-row"
                    role="button"
                    tabIndex={0}
                    onClick={e => {
                      if ((e.target as Element)?.closest("button")) return
                      feel("open")
                      openQuest(quest, god.id)
                    }}
                    onKeyDown={e => {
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
              })}
            </div>
          </section>
        )}

        {/* 2. THE WORLD MAP — Citadels on engraved atlas ground */}
        <section className="wd-sec" aria-label="World map of Gods">
          <div className="wd-sec-head">
            <span className="wd-sec-label">
              <ArtIcon name="map" size={14} tone={tone} />
              <span>Gods</span>
              <span className="gk-num">{gods.length}</span>
            </span>
          </div>

          <div className="wd-map">
            <div className="wd-map-ground" aria-hidden="true">
              <div dangerouslySetInnerHTML={{ __html: mapGround("grid", { tone }) }} />
              <div dangerouslySetInnerHTML={{ __html: mapGround("rings", { tone }) }} />
              <div dangerouslySetInnerHTML={{ __html: mapGround("veins", { tone }) }} />
            </div>

            <div className="wd-citadels">
              {gods.map(g => {
                const proj = projectById.get(g.id)
                const godQuests = live.quest.filter(q => q.project === g.id)
                const deliveredCount = godQuests.filter(q => q.state === "delivered").length
                const hasStuck = godQuests.some(q => q.state === "stuck")
                const isWorking = g.running.length > 0 || !!(proj?.god && !proj.god.ended)
                const stage = citadelStageFor(deliveredCount)
                const cState: CitadelState = hasStuck ? "cracked" : isWorking ? "night" : "whole"
                const needsCount = g.you.length
                return (
                  <button
                    key={g.id}
                    type="button"
                    className="wd-place"
                    data-cracked={hasStuck || undefined}
                    onClick={() => {
                      feel("open")
                      openGod(g)
                    }}
                  >
                    <div className="wd-citadel-art">
                      <div
                        style={{ width: "100%", height: "100%" }}
                        aria-hidden="true"
                        dangerouslySetInnerHTML={{ __html: citadel(stage, cState, { tone }) }}
                      />
                      {needsCount > 0 ? (
                        <span className="wd-place-badge" data-tone="you" aria-label={`${needsCount} need you`}>
                          {needsCount}
                        </span>
                      ) : g.running.length > 0 ? (
                        <span className="wd-place-badge" data-tone="run" aria-label={`${g.running.length} running`}>
                          {g.running.length}
                        </span>
                      ) : null}
                    </div>
                    <span className="wd-place-name">{g.name}</span>
                    <span className="wd-place-line">{g.line}</span>
                    <span className="wd-place-meta">
                      {isWorking && <span className="wd-live-spark" aria-hidden="true" />}
                      <span>{deliveredCount} live</span>
                      {g.running.length > 0 && <span>· {g.running.length} building</span>}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        </section>

        {/* 3. QUIET STRIP OF BEINGS + TODAY'S WINS AS SMALL RELICS */}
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
                      dangerouslySetInnerHTML={{
                        __html: beingSvg(a.sigil ?? hashStr(a.who) + 1, a.level ?? 1, "working", {
                          theme: tone === "light" ? "light" : "dark",
                          size: 28,
                        }),
                      }}
                    />
                    <span className="wd-being-text">
                      <span className="wd-being-who">{a.who} · {a.projectName}</span>
                      <span className="wd-being-does">{a.does}</span>
                    </span>
                    <span className="wd-being-time">{formatSince(a.since, now)}</span>
                  </button>
                ))}
              </div>
            ) : (
              <p style={{ fontSize: 13, color: "var(--dim)" }}>No agents running right now.</p>
            )}
          </section>

          <section className="wd-sec" aria-label="Live today">
            <div className="wd-sec-head">
              <span className="wd-sec-label">
                <ArtIcon name="trophy" size={14} tone={tone} />
                <span>Live today</span>
                <span className="wd-sec-count" data-tone={deliveredToday.length > 0 ? "run" : undefined}>
                  {deliveredToday.length}
                </span>
              </span>
            </div>
            {deliveredToday.length > 0 ? (
              <div className="wd-relics">
                {deliveredToday.slice(0, 6).map(({ quest, project, glance }) => (
                  <button
                    key={quest.id}
                    type="button"
                    className="wd-relic-chip"
                    onClick={() => {
                      feel("open")
                      openQuest(glance, project.id)
                    }}
                  >
                    <span
                      className="wd-relic-svg"
                      aria-hidden="true"
                      dangerouslySetInnerHTML={{ __html: relicSvgForQuest(quest, tone, 30) }}
                    />
                    <span className="wd-relic-body">
                      <span className="wd-relic-title">#{quest.n} {quest.title}</span>
                      <span className="wd-relic-meta">
                        <span className="wd-relic-god">{project.name}</span> · {clock(quest.ended ?? quest.at)}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <p style={{ fontSize: 13, color: "var(--dim)" }}>Nothing went live yet today.</p>
            )}
          </section>
        </div>

        {/* Rooms quick strip when present */}
        {activeRooms.length > 0 && (
          <section className="wd-sec" aria-label="Rooms">
            <div className="wd-sec-head">
              <span className="wd-sec-label">
                <ArtIcon name="room" size={14} tone={tone} />
                <span>Rooms</span>
                <span className="gk-num">{activeRooms.length}</span>
              </span>
            </div>
            <div className="wd-rooms">
              {activeRooms.map(r => {
                const roomAsks = live.quest.filter(q => q.room === r.id && needsYou(q)).length
                return (
                  <button
                    key={r.id}
                    type="button"
                    className="wd-room-row"
                    onClick={() => {
                      feel("open")
                      if (onOpenRoom) onOpenRoom(r)
                      else go(`r/${r.id}`)
                    }}
                  >
                    <ArtIcon name="room" size={18} tone={tone} />
                    <span className="wd-room-body">
                      <b>{r.name}</b>
                      <small>{roomAsks > 0 ? `${roomAsks} need you` : `${r.gods.length} Gods`}</small>
                    </span>
                    {roomAsks > 0 ? (
                      <span className="wd-sec-count" data-tone="you">{roomAsks}</span>
                    ) : (
                      <ArtIcon name="next" size={14} tone={tone} />
                    )}
                  </button>
                )
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
