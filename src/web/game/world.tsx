/**
 * World: all Gods at a glance.
 * Shows everything needing the owner on top, all Gods as forged GodCards, all agents at work now,
 * and what went live today. Redirects straight to the single God when only one exists.
 *
 * All sentences, states, ETAs and numbers come directly from src/web/game/glance.ts.
 */
import { useEffect, useMemo, useState } from "react"
import { needsYou } from "../../status.ts"
import type { Project, Room, Task } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { order, useAllTasks, useLive, type State } from "../live.ts"
import { shortModel } from "../promises.tsx"
import { questPath } from "../quest.tsx"
import { clock, go, Icon, over } from "../ui.tsx"
import { NoRooms, Welcome } from "./gate.tsx"
import { godGlance as makeGodGlance, questGlance as makeQuestGlance } from "./glance.ts"
import {
  Button,
  Empty,
  Glyph,
  GodCard,
  Hud,
  Now,
  Plate,
  pushToast,
  QuestCard,
  SigilFrame,
  Stats,
  Tag,
  useClock,
  type Doing,
  type GodGlance,
  type Move,
  type QuestGlance,
  type Stat,
  type Tone,
} from "./kit.tsx"
import "./world.css"

// ==========================================================================
// 1. SHARED HELPERS BACKED BY src/web/game/glance.ts
// ==========================================================================

export function isSameDay(at: number, now: number): boolean {
  const a = new Date(at)
  const b = new Date(now)
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

export function godSigilNumber(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
  return (Math.abs(h) % 12) + 1
}

export function projectGodGlance(p: Project, live: State, tasks: readonly Task[], now: number): GodGlance {
  return makeGodGlance(p, {
    quests: live.quest,
    tasks,
    leaders: live.leader,
    servers: live.server,
    now,
    guest: live.me?.role === "guest",
  })
}

export type ActiveDoingEntry = Doing & {
  projectId: string
  projectName: string
  questId?: string
  questN?: number
  roomId?: string
  href: string
}

/** Every live agent across all active Gods, rooms, quests, and tasks. */
export function activeDoingAll(live: State, tasks: readonly Task[], now = Date.now()): ActiveDoingEntry[] {
  const out: ActiveDoingEntry[] = []
  const projectMap = new Map(live.project.map(p => [p.id, p]))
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
    for (const d of g.now) {
      out.push({
        ...d,
        projectId: p.id,
        projectName: p.name,
        questId: q.id,
        questN: q.n,
        roomId: q.room,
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
// 2. WORLD PAGE — All Gods at a glance
// ==========================================================================

export type WorldProps = {
  live?: State
  tasks?: Task[]
  now?: number
  /** When true (default), having exactly 1 active God and 0 rooms navigates straight to that God. */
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
  const guest = live.me?.role === "guest"

  const [showAllYou, setShowAllYou] = useState(false)
  const [showAllAgents, setShowAllAgents] = useState(false)
  const [showAllLive, setShowAllLive] = useState(false)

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

  // Single God: lead straight there without an extra click.
  useEffect(() => {
    if (!autoRedirectSingle || guest) return
    if (gods.length === 1 && activeRooms.length === 0) {
      const only = gods[0]!
      if (onOpenGod) onOpenGod(only)
      else go(`w/${only.id}`)
    }
  }, [autoRedirectSingle, guest, gods, activeRooms.length, onOpenGod])

  const allYou = useMemo(() => {
    const items: { god: GodGlance; quest: QuestGlance }[] = []
    for (const g of gods) {
      for (const q of g.you) items.push({ god: g, quest: q })
    }
    return items
  }, [gods])

  const allDoing = useMemo(() => activeDoingAll(live, tasks, now), [live, tasks, now])

  const deliveredToday = useMemo(() => {
    const activeIds = new Set(activeProjects.map(p => p.id))
    const projectMap = new Map(activeProjects.map(p => [p.id, p]))
    const glanceById = new Map<string, QuestGlance>()
    for (const g of gods) for (const q of g.lately) glanceById.set(q.id, q)
    return live.quest
      .filter(q => activeIds.has(q.project) && q.state === "delivered" && isSameDay(q.ended ?? q.at, now))
      .sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at))
      .map(q => {
        const p = projectMap.get(q.project)!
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
  }, [activeProjects, gods, live, tasks, now])

  if (guest) {
    if (!activeRooms.length) return <NoRooms />
    return (
      <div className="wd-page">
        <div className="wd-shell">
          <Hud
            title="Your rooms"
            gets="Shared spaces where you collaborate with the owner and Ichor Gods."
            state={`${activeRooms.length} ${activeRooms.length === 1 ? "room" : "rooms"}`}
            tone="calm"
          />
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
                  <SigilFrame sigil={godSigilNumber(r.id)} kind="room" tone="calm" size={34} />
                  <span className="wd-room-body">
                    <b>{r.name}</b>
                    <small>{r.gods.length} {r.gods.length === 1 ? "God" : "Gods"} inside</small>
                  </span>
                  <Glyph name="next" size={14} />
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
  const totalWaiting = gods.reduce((n, g) => n + g.waiting.length, 0)
  const serversAwake = live.server.filter(s => s.on && s.load?.online).length
  const serversAway = live.server.filter(s => s.on && s.load && !s.load.online && !s.rented).length

  const hudTone: Tone =
    allYou.length > 0 ? "you"
    : allDoing.length > 0 || totalRunning > 0 ? "run"
    : serversAway > 0 ? "bad"
    : deliveredToday.length > 0 ? "done"
    : "calm"

  const hudState =
    allYou.length > 0 ? `${allYou.length} need you`
    : allDoing.length > 0 ? `${allDoing.length} active now`
    : totalRunning > 0 ? `${totalRunning} building`
    : "All quiet"

  const hudSentence = (() => {
    const bits: string[] = []
    if (allYou.length > 0) bits.push(allYou.length === 1 ? "1 quest waits for you" : `${allYou.length} quests wait for you`)
    if (totalRunning > 0) bits.push(`${totalRunning} being built`)
    if (deliveredToday.length > 0) bits.push(`${deliveredToday.length} live today`)
    if (!bits.length) return `${gods.length} Gods standing ready — open any workspace to post a quest.`
    return `${gods.length} Gods: ${bits.join(", ")}.`
  })()

  const openGod = (g: GodGlance) => {
    if (onOpenGod) onOpenGod(g)
    else go(`w/${g.id}`)
  }

  const openQuest = (q: QuestGlance, projectId: string) => {
    if (onOpenQuest) {
      onOpenQuest(q, projectId)
      return
    }
    const raw = live.quest.find(x => x.id === q.id)
    const room = raw?.room ? live.room.find(r => r.id === raw.room) : undefined
    go(raw ? questPath(raw, room) : `w/${projectId}/quest/${q.id}`)
  }

  const handleMove = (m: Move, q: QuestGlance) => {
    if (onMove) onMove(m, q)
    else executeQuestMove(m, q, live)
  }

  const visibleYou = showAllYou ? allYou : allYou.slice(0, 3)
  const visibleAgents = showAllAgents ? allDoing : allDoing.slice(0, 4)
  const visibleLive = showAllLive ? deliveredToday : deliveredToday.slice(0, 4)

  const worldStats: Stat[] = [
    { key: "gods", name: "Gods", value: String(gods.length), tip: "Active repositories commanded in Ichor." },
    { key: "you", name: "Needs you", value: String(allYou.length), tip: "Quests across all Gods paused until you act.", tone: allYou.length > 0 ? "you" : "calm" },
    { key: "agents", name: "Agents", value: String(allDoing.length), tip: "Gods, Leaders, builders and Judges running right now.", tone: allDoing.length > 0 ? "run" : "calm" },
    { key: "servers", name: "Servers", value: serversAway > 0 ? `${serversAwake} (${serversAway} away)` : String(serversAwake), tip: "Machines awake right now. Tap to open Servers.", tone: serversAway > 0 ? "bad" : serversAwake > 0 ? "done" : "wait" },
    { key: "today", name: "Live today", value: String(deliveredToday.length), tip: "Quests delivered to main today.", tone: deliveredToday.length > 0 ? "done" : "calm" },
    { key: "waiting", name: "Waiting", value: String(totalWaiting), tip: "Quests queued or waiting on room/dependencies.", tone: totalWaiting > 0 ? "wait" : "calm" },
  ]

  return (
    <div className="wd-page" data-world="true">
      <div className="wd-shell">
        <Hud
          title="All Gods"
          gets={hudSentence}
          state={hudState}
          tone={hudTone}
          extra={
            <div className="wd-hud-actions">
              <Button
                kind="quiet"
                size="sm"
                icon={<Icon name="server" size={14} />}
                tip="Open base machines, agents and rented capacity."
                onClick={() => (onOpenServers ? onOpenServers() : go("servers"))}
              >
                Servers
              </Button>
              <Button
                kind="main"
                size="sm"
                icon={<Icon name="plus" size={14} />}
                tip="Connect a new Git repository and wake its God."
                onClick={() => (onAddWorkspace ? onAddWorkspace() : go("settings/add"))}
              >
                Add God
              </Button>
            </div>
          }
        />

        <div className="wd-grid">
          <div className="wd-main">
            {/* 1. EVERYTHING THAT NEEDS THE OWNER ON TOP */}
            {allYou.length > 0 && (
              <section className="wd-sec" aria-label="Needs you across all Gods">
                <div className="wd-sec-head">
                  <span className="wd-sec-title" data-tone="you">
                    <Glyph name="you" size={13} />
                    Needs you ({allYou.length})
                  </span>
                  {allYou.length > 3 && (
                    <Button kind="quiet" size="sm" onClick={() => setShowAllYou(v => !v)}>
                      {showAllYou ? "Show fewer" : `Show all ${allYou.length}`}
                    </Button>
                  )}
                </div>
                <div className="wd-you-list">
                  {visibleYou.map(({ god, quest }) => (
                    <div key={quest.id} className="wd-you-row">
                      <div className="wd-you-top">
                        <span className="wd-you-god">
                          <SigilFrame sigil={godSigilNumber(god.id)} kind="workspace" tone="you" size={20} />
                          <span>{god.name}</span>
                        </span>
                        <Tag tone={quest.tone === "bad" ? "bad" : "you"}>{quest.state}</Tag>
                      </div>
                      <QuestCard
                        quest={quest}
                        size="line"
                        onOpen={q => openQuest(q, god.id)}
                        onMove={handleMove}
                      />
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* 2. ALL GODS AS PLACES (GodCard) */}
            <section className="wd-sec" aria-label="All Gods">
              <div className="wd-sec-head">
                <span className="wd-sec-title">
                  Gods ({gods.length})
                </span>
              </div>
              <div className="wd-gods">
                {gods.map(g => (
                  <div key={g.id} className="wd-god-wrap">
                    <GodCard
                      god={g}
                      sigil={godSigilNumber(g.id)}
                      compact={visibleYou.some(x => x.god.id === g.id)}
                      onOpen={openGod}
                      onOpenQuest={q => openQuest(q, g.id)}
                      onMove={handleMove}
                      onStat={() => openGod(g)}
                    />
                  </div>
                ))}
              </div>
            </section>
          </div>

          <div className="wd-side">
            {/* 3. ALL AGENTS AT WORK */}
            <Plate tone={allDoing.length > 0 ? "run" : "calm"} cut="md" className="wd-sec">
              <div className="wd-sec-head">
                <span className="wd-sec-title" data-tone={allDoing.length > 0 ? "run" : "calm"}>
                  Agents at work
                </span>
                <span className="gk-num" style={{ fontSize: 11.5, color: "var(--dim)" }}>
                  {allDoing.length > visibleAgents.length ? `${visibleAgents.length} of ${allDoing.length} active` : `${allDoing.length} active`}
                </span>
              </div>
              {allDoing.length > 0 ? (
                <>
                  <Now
                    items={visibleAgents}
                    label="Agents at work"
                    now={now}
                    onSelect={d => {
                      const entry = allDoing.find(x => x.key === d.key)
                      if (entry?.href) go(entry.href)
                    }}
                  />
                  {allDoing.length > 4 && (
                    <Button kind="quiet" size="sm" onClick={() => setShowAllAgents(v => !v)}>
                      {showAllAgents ? "Show fewer" : `Show all ${allDoing.length} active`}
                    </Button>
                  )}
                </>
              ) : (
                <Empty
                  title="No agents running"
                  text="All Gods and builders are idle right now. Open a God to start a quest."
                  tone="calm"
                />
              )}
            </Plate>

            {/* 4. WHAT WENT LIVE TODAY */}
            <Plate tone={deliveredToday.length > 0 ? "done" : "calm"} cut="md" className="wd-sec">
              <div className="wd-sec-head">
                <span className="wd-sec-title" data-tone={deliveredToday.length > 0 ? "done" : "calm"}>
                  <Glyph name="check" size={13} />
                  Live today ({deliveredToday.length})
                </span>
                {deliveredToday.length > 4 && (
                  <Button kind="quiet" size="sm" onClick={() => setShowAllLive(v => !v)}>
                    {showAllLive ? "Show fewer" : `All ${deliveredToday.length}`}
                  </Button>
                )}
              </div>
              {visibleLive.length > 0 ? (
                <div className="wd-live-list">
                  {visibleLive.map(({ quest, project, glance }) => (
                    <button
                      key={quest.id}
                      type="button"
                      className="wd-live-row"
                      onClick={() => {
                        feel("open")
                        openQuest(glance, project.id)
                      }}
                    >
                      <span className="gk-qnum">#{quest.n}</span>
                      <span className="wd-live-body">
                        <span className="wd-live-title">{quest.title}</span>
                        <span className="wd-live-sub">{glance.gets}</span>
                      </span>
                      <span className="wd-live-meta">
                        <span className="wd-live-god">{project.name}</span>
                        <time>{clock(quest.ended ?? quest.at)}</time>
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <p style={{ fontSize: 13, color: "var(--dim)" }}>Nothing shipped yet today.</p>
              )}
            </Plate>

            {/* 5. ROOMS QUICK LIST (if any) */}
            {activeRooms.length > 0 && (
              <Plate tone="calm" cut="md" className="wd-sec">
                <div className="wd-sec-head">
                  <span className="wd-sec-title">Rooms ({activeRooms.length})</span>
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
                        <SigilFrame sigil={godSigilNumber(r.id)} kind="room" tone={roomAsks > 0 ? "you" : "calm"} size={30} />
                        <span className="wd-room-body">
                          <b>{r.name}</b>
                          <small>{roomAsks > 0 ? `${roomAsks} need you` : `${r.gods.length} Gods`}</small>
                        </span>
                        {roomAsks > 0 ? <Tag tone="you">{roomAsks}</Tag> : <Glyph name="next" size={14} />}
                      </button>
                    )
                  })}
                </div>
              </Plate>
            )}

            {/* 6. DEVELOPER STATS */}
            <Stats
              items={worldStats}
              label="World stats"
              onSelect={s => {
                if (s.key === "servers") {
                  if (onOpenServers) onOpenServers()
                  else go("servers")
                }
              }}
            />
          </div>
        </div>
      </div>
    </div>
  )
}
