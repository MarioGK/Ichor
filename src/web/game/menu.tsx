/**
 * Menu at the side (desktop & phone #menu) and truthful bottom bar on the phone.
 * Drop-in replacement for src/web/rail.tsx and app.tsx's phone tabbar.
 *
 * Round 2 discipline:
 * - Entries stay calmly on the dark ground (no gold plates on rows).
 * - Gold is ONLY the small waiting count badge.
 * - Footer: Servers, Quota (dedicated slot between Servers and Settings), Settings.
 * - Phone bottom bar: Gods, God, Quests (and Inbox when Quest 17 wires onOpenInbox) — at most 4.
 *   Servers, Quota, Settings, and Search live in the menu without duplicating the bottom bar.
 */
import { useEffect, useMemo, useState } from "react"
import { plain } from "../../blocks.ts"
import type { Need } from "../../needs.ts"
import { spaceLine } from "../../status.ts"
import type { Project, Room, Task } from "../../types.ts"
import { openAdd } from "../add.tsx"
import dark from "../brand/wordmark.svg"
import { feel } from "../effects/feel.ts"
import { order, useAllTasks, useLive, type State } from "../live.ts"
import { liveNeeds, useOpenNeeds } from "../notify.tsx"
import { projectSummary, roomSummary, useRailOrder } from "../order.ts"
import { busy, go, needs, short, WorkspaceLogo, type Route } from "../ui.tsx"
import { useArtTone } from "./gate.tsx"
import { Button, SigilFrame, Tag } from "./kit.tsx"
import { QuotaEntry } from "../quota-entry.tsx"
import { SearchTrigger } from "./search.tsx"
import { activeDoingAll, ArtIcon, godSigilNumber } from "./world.tsx"
import "./menu.css"

/** Half-minute clock for "Delivered N min ago" lines without ticking every second. */
function useHalfMinute(override?: number): number {
  const [now, setNow] = useState(() => override ?? Date.now())
  useEffect(() => {
    if (override !== undefined) return
    const bump = () => setNow(Date.now())
    const timer = setInterval(bump, 30_000)
    const onVisible = () => { if (!document.hidden) bump() }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [override])
  return override ?? now
}

export const QUOTA_EVENT = "ichor:open-quota"

/** Groups open needs by workspace, room, and server billing once for the whole menu. */
export function groupNeeds(items: readonly Need[]) {
  const byProject = new Map<string, number>()
  const byRoom = new Map<string, number>()
  let hasMoney = false
  for (const n of items) {
    // A quest in a room counts for its room and for its God, so a God's badge agrees with its line.
    if (n.room) byRoom.set(n.room, (byRoom.get(n.room) ?? 0) + 1)
    if (n.project) byProject.set(n.project, (byProject.get(n.project) ?? 0) + 1)
    else if (n.kind === "money") hasMoney = true
  }
  return { byProject, byRoom, hasMoney }
}

export const needCountLabel = (count: number) => count > 1 ? `${count} things need you` : "Needs you"

/** Kept exported with identical signature to src/web/rail.tsx for drop-in compatibility. */
export const status = (p: Project, live: State) => {
  const quests = live.quest.filter(q => q.project === p.id)
  const reading = (p.god && !p.god.ended ? 1 : 0) + Object.values(p.halls ?? {}).filter(r => !r.ended).length
  return { ask: liveNeeds(live).filter(n => n.project === p.id).length, work: quests.filter(busy).length + reading }
}

const latestMessage = (live: State, match: (m: State["message"][number]) => boolean) =>
  live.message.reduce<State["message"][number] | undefined>((a, m) => (match(m) && (!a || m.at > a.at) ? m : a), undefined)

export const snippet = (m: State["message"][number], live: Pick<State, "quest" | "project">) => plain(m.text, {
  brackets: m.from === "god",
  questTitle: n => live.quest.find(q => q.project === m.project && q.n === n)?.title,
  workspace: live.project.find(p => p.id === m.project)?.name,
}).slice(0, 80)

function Wordmark() {
  return (
    <picture className="mn-wordmark">
      <img src={dark} alt="Ichor" width={104} height={30} />
    </picture>
  )
}

function GodPicture({ p, active, surface }: { p: Project; active: boolean; surface: "ground" | "raise" }) {
  if (p.logo?.show?.id) {
    return <WorkspaceLogo projectId={p.id} logoId={p.logo.show.id} size={36} surface={surface} />
  }
  return <SigilFrame sigil={godSigilNumber(p.id)} kind="workspace" tone={active ? "run" : "calm"} size={36} active={active} />
}

// ==========================================================================
// 1. SIDE MENU (Desktop rail + Phone #menu view)
// ==========================================================================

export type MenuProps = {
  route: Route
  current?: string
  live?: State
  tasks?: Task[]
  now?: number
  onGo?: (to: string) => void
}

export function Menu({
  route,
  current,
  live: propLive,
  tasks: propTasks,
  now: propNow,
  onGo,
}: MenuProps) {
  const liveStore = useLive()
  const tasksStore = useAllTasks()
  const live = propLive ?? liveStore
  const tasks = propTasks ?? tasksStore
  const now = useHalfMinute(propNow)
  const tone = useArtTone()
  const nav = onGo ?? go
  const guest = live.me?.role === "guest"

  const [addingRoom, setAddingRoom] = useState(false)

  const { projects: orderedProjects, rooms: orderedRooms, listProps } = useRailOrder(live, route)
  const archivedProjects = useMemo(() => new Set(live.project.filter(p => p.archived).map(p => p.id)), [live.project])
  const archivedRooms = useMemo(() => new Set(live.room.filter(r => r.archived).map(r => r.id)), [live.room])
  const projectById = useMemo(() => new Map(live.project.map(p => [p.id, p])), [live.project])

  const openNeedList = useOpenNeeds(live)
  const { byProject, byRoom, hasMoney } = useMemo(() => groupNeeds(openNeedList), [openNeedList])

  const totalAsks = openNeedList.length
  const totalRunning = useMemo(
    () => live.quest.filter(q => !archivedProjects.has(q.project) && busy(q) && !needs(q)).length,
    [live.quest, archivedProjects],
  )
  const awayServers = live.server.filter(s => s.on && s.load && !s.load.online && !s.rented).length
  const awakeServers = live.server.filter(s => s.on && s.load?.online).length
  const activeAgents = useMemo(() => activeDoingAll(live, tasks, now).length, [live, tasks, now])
  const scheduleMark = useMemo(() => {
    if (guest) return undefined
    const failed = live.schedule.some(s => s.said?.startsWith("Failed"))
      || (["tidy", "improve", "threads"] as const).some(kind => {
        const latest = live.routine
          .filter(r => r.kind === kind && r.state !== "running" && (!r.project || !archivedProjects.has(r.project)))
          .sort((a, b) => b.at - a.at)[0]
        return latest?.state === "failed"
      })
    if (failed) return { tone: "bad" as const, text: "Failed" }
    const waiting = live.schedule.some(s =>
      Object.entries(s.places ?? {}).some(([pid, pl]) => !!pl.waits && !archivedProjects.has(pid)),
    )
    if (waiting) return { tone: "you" as const, text: "Waiting" }
    return undefined
  }, [guest, live.schedule, live.routine, archivedProjects])

  const isWorldPage = route.at === "home" && !current

  return (
    <nav className="rail mn-rail" aria-label="Ichor">
      <header className="mn-head">
        <button
          type="button"
          className="mn-brand"
          aria-label="Ichor — All Gods"
          onClick={() => {
            feel("switch")
            nav("")
          }}
        >
          <Wordmark />
        </button>
        {live.state !== "open" && (
          <Tag tone="wait">{live.state === "closed" ? "Offline" : "Connecting"}</Tag>
        )}
      </header>

      <SearchTrigger />

      <div className="mn-scroll" {...listProps}>
        {/* World map button — calm on ground, gold ONLY on waiting count */}
        {!guest && orderedProjects.length > 1 && (
          <button
            type="button"
            className="mn-world-btn"
            aria-current={isWorldPage ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("")
            }}
          >
            <ArtIcon name="map" size={18} tone={tone} />
            <span className="mn-world-body">
              <span>All Gods</span>
              <span className="mn-world-sub">
                {totalAsks > 0
                  ? `${needCountLabel(totalAsks)} · ${totalRunning} building`
                  : totalRunning > 0
                    ? `${totalRunning} building across ${orderedProjects.length} Gods`
                    : `${orderedProjects.length} Gods ready`}
              </span>
            </span>
            {totalAsks > 0 ? (
              <span className="mn-badge" data-tone="you">{totalAsks}</span>
            ) : totalRunning > 0 ? (
              <span className="mn-badge" data-tone="run">{totalRunning}</span>
            ) : null}
          </button>
        )}

        {/* GODS (urgent first, then work running, then recent; held steady while interacted with) */}
        {!guest && (
          <>
            <div className="mn-sec-head">
              <h2>Gods</h2>
              <span className="gk-num" style={{ fontSize: 11, color: "var(--dim)" }}>{orderedProjects.length}</span>
            </div>
            <ul className="mn-list" data-list="gods">
              {orderedProjects.map((p, i) => {
                const s = projectSummary(p, live, archivedRooms)
                const sl = spaceLine({
                  quests: s.quests,
                  live: !!p.live,
                  reading: s.reading,
                  lastWroteAt: s.lastWroteAt,
                  now,
                  guest,
                  archived: !!p.archived,
                })
                const fallback = s.lastMessage
                  ? `${s.lastMessage.from === "god" ? "God" : "You"}: ${snippet(s.lastMessage, live) || "Attached a file"}`
                  : "No messages yet"
                const second = sl?.text ?? fallback
                const askLine = !!sl?.ask
                const ask = byProject.get(p.id) ?? s.ask
                const runningQuests = s.quests.filter(q => busy(q) && !needs(q)).length
                const isSelected = current === p.id
                const isRunning = runningQuests > 0 || s.reading
                const lastAt = s.lastAt || undefined
                const shortcut = i < 9 ? i + 1 : undefined
                return (
                  <li key={p.id}>
                    <button
                      type="button"
                      className="mn-row"
                      aria-current={isSelected ? "page" : undefined}
                      aria-keyshortcuts={shortcut !== undefined ? `Alt+${shortcut}` : undefined}
                      onClick={() => {
                        feel("switch")
                        nav(`w/${p.id}`)
                      }}
                    >
                      <GodPicture p={p} active={isRunning} surface={isSelected ? "raise" : "ground"} />
                      <span className="mn-row-body">
                        <span className="mn-row-top">
                          <span className="mn-row-name">{p.name}</span>
                          <span className="mn-row-top-right">
                            {lastAt ? <time className="mn-row-time">{short(lastAt)}</time> : null}
                            {shortcut !== undefined && <kbd className="row-key" aria-hidden="true">{shortcut}</kbd>}
                          </span>
                        </span>
                        <span className="mn-row-bottom">
                          <span className="mn-row-line" data-ask={askLine || undefined} title={second}>{second}</span>
                          {ask > 0 ? (
                            <span className="mn-badge" data-tone="you" aria-label={needCountLabel(ask)}>{ask}</span>
                          ) : runningQuests > 0 ? (
                            <span className="mn-badge" data-tone="run" aria-label={`${runningQuests} running`}>{runningQuests}</span>
                          ) : s.reading ? (
                            <span className="mn-dot" role="img" aria-label="God is reading" title="God is reading" />
                          ) : null}
                        </span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
            <button
              type="button"
              className="mn-add"
              onClick={() => {
                feel("open")
                openAdd()
              }}
            >
              <ArtIcon name="plus" size={14} tone={tone} />
              <span>Add a workspace</span>
            </button>
          </>
        )}

        {/* ROOMS (urgent first for owner, work -> recent for guests; held steady while interacted with) */}
        {(orderedRooms.length > 0 || !guest) && (
          <>
            <div className="mn-sec-head">
              <h2>Rooms</h2>
              {!guest && (
                <button
                  type="button"
                  className="mn-icon-btn"
                  aria-label="New room"
                  title="New room"
                  aria-expanded={addingRoom}
                  onClick={() => {
                    feel("open")
                    setAddingRoom(v => !v)
                  }}
                >
                  <ArtIcon name="plus" size={15} tone={tone} />
                </button>
              )}
            </div>
            {addingRoom && <NewRoomForm projects={orderedProjects} done={() => setAddingRoom(false)} />}
            <ul className="mn-list" data-list="rooms">
              {orderedRooms.map(r => {
                const s = roomSummary(r, live, archivedProjects, projectById)
                const sl = spaceLine({
                  quests: s.quests,
                  live: pid => !!projectById.get(pid)?.live,
                  reading: s.reading,
                  lastWroteAt: s.lastWroteAt,
                  now,
                  guest,
                  archived: !!r.archived,
                  archivedProjects,
                })
                const m = s.lastMessage
                const who = m && (m.from === "god" ? "God" : m.by === live.me?.id ? "You" : live.user.find(u => u.id === m.by)?.name)
                const fallback = m ? `${who ? `${who}: ` : ""}${snippet(m, live) || "Attached a file"}` : "No messages yet"
                const second = sl?.text ?? fallback
                const askLine = !guest && !!sl?.ask
                const ask = guest ? 0 : (byRoom.get(r.id) ?? s.ask)
                const runningQuests = s.quests.filter(q => busy(q) && (guest || !needs(q))).length
                const isSelected = current === r.id
                return (
                  <li key={r.id}>
                    <button
                      type="button"
                      className="mn-row"
                      aria-current={isSelected ? "page" : undefined}
                      onClick={() => {
                        feel("switch")
                        nav(`r/${r.id}`)
                      }}
                    >
                      <SigilFrame sigil={godSigilNumber(r.id)} kind="room" tone={s.work > 0 ? "run" : "calm"} size={36} active={s.work > 0} />
                      <span className="mn-row-body">
                        <span className="mn-row-top">
                          <span className="mn-row-name">{r.name}</span>
                          {s.lastAt ? <time className="mn-row-time">{short(s.lastAt)}</time> : null}
                        </span>
                        <span className="mn-row-bottom">
                          <span className="mn-row-line" data-ask={askLine || undefined} title={second}>{second}</span>
                          {ask > 0 ? (
                            <span className="mn-badge" data-tone="you" aria-label={needCountLabel(ask)}>{ask}</span>
                          ) : runningQuests > 0 ? (
                            <span className="mn-badge" data-tone="run" aria-label={`${runningQuests} running`}>{runningQuests}</span>
                          ) : s.reading ? (
                            <span className="mn-dot" role="img" aria-label="God is reading" title="God is reading" />
                          ) : null}
                        </span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </div>

      {/* FOOTER: Servers -> Quota (dedicated slot) -> Settings */}
      <footer className="mn-foot">
        {!guest && (
          <button
            type="button"
            className="mn-foot-btn"
            aria-current={route.at === "servers" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("servers")
            }}
          >
            <ArtIcon name="server" size={17} tone={tone} />
            <span>Servers</span>
            <span
              className="mn-foot-meta"
              data-tone={awayServers > 0 ? "bad" : hasMoney ? "you" : activeAgents > 0 ? "run" : undefined}
            >
              {awayServers > 0
                ? `${awayServers} away`
                : hasMoney
                  ? "Needs you"
                  : activeAgents > 0
                  ? `${awakeServers} up · ${activeAgents} active`
                  : awakeServers > 0
                    ? `${awakeServers} awake`
                    : ""}
            </span>
          </button>
        )}

        {!guest && (
          <button
            type="button"
            className="mn-foot-btn"
            aria-current={route.at === "folder" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("folder")
            }}
          >
            <ArtIcon name="store" size={17} tone={tone} />
            <span>God’s folder</span>
            <span className="mn-foot-meta" data-tone={live.home?.state === "offline" ? "bad" : undefined}>
              {live.home?.pending ? `${live.home.pending} waiting` : live.home?.state === "offline" ? "Offline" : ""}
            </span>
          </button>
        )}

        {!guest && (
          <button
            type="button"
            className="mn-foot-btn"
            aria-current={route.at === "schedules" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("schedules")
            }}
          >
            <ArtIcon name="schedule" size={17} tone={tone} />
            <span>Schedules</span>
            {scheduleMark && (
              <span className="mn-foot-meta" data-tone={scheduleMark.tone} data-mark="">
                {scheduleMark.text}
              </span>
            )}
          </button>
        )}

        {!guest && <QuotaEntry className="mn-foot-btn" icon={<ArtIcon name="cost" size={17} tone={tone} />} />}

        <button
          type="button"
          className="mn-foot-btn"
          aria-current={route.at === "settings" ? "page" : undefined}
          onClick={() => {
            feel("switch")
            nav("settings")
          }}
        >
          <ArtIcon name="gear" size={17} tone={tone} />
          <span>Settings</span>
        </button>
      </footer>

    </nav>
  )
}

export const Rail = Menu

function NewRoomForm({ projects, done }: { projects: Project[]; done: () => void }) {
  return (
    <form
      className="mn-new-room"
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); done() } }}
      onSubmit={e => {
        e.preventDefault()
        const form = new FormData(e.currentTarget)
        const name = String(form.get("name")).trim()
        if (name && order("room", { name, gods: form.getAll("god") })) {
          feel("send")
          done()
        }
      }}
    >
      <input
        type="text"
        name="name"
        autoFocus
        required
        maxLength={60}
        placeholder="Name of the room"
        aria-label="Name of the room"
      />
      <fieldset>
        <legend>Gods in it</legend>
        {projects.map((p, i) => (
          <label key={p.id} className="mn-check">
            <input type="checkbox" name="god" value={p.id} defaultChecked={!i} />
            {p.logo?.show?.id
              ? <WorkspaceLogo projectId={p.id} logoId={p.logo.show.id} size={20} />
              : <SigilFrame sigil={godSigilNumber(p.id)} kind="workspace" size={20} />}
            <span>{p.name}</span>
          </label>
        ))}
      </fieldset>
      <div style={{ display: "flex", gap: 8 }}>
        <Button type="submit" kind="main" size="sm">Make room</Button>
        <Button kind="quiet" size="sm" onClick={done}>Cancel</Button>
      </div>
    </form>
  )
}

// ==========================================================================
// 2. PHONE BOTTOM BAR — Gods, God, Quests (+ Inbox when Quest 17 adds it)
// ==========================================================================

export type PhoneBarProps = {
  route: Route
  view: string
  project?: Project
  room?: Room
  live?: State
  /** Plugged in by Quest 17 when the Inbox page lands; omitted until then so there are 3 tabs (max 4). */
  onOpenInbox?: () => void
  inboxCount?: number
  inboxActive?: boolean
  onGo?: (to: string) => void
}

export function PhoneBar({
  route,
  view,
  project,
  room,
  live: propLive,
  onOpenInbox,
  inboxCount = 0,
  inboxActive,
  onGo,
}: PhoneBarProps) {
  const liveStore = useLive()
  const live = propLive ?? liveStore
  const tone = useArtTone()
  const nav = onGo ?? go
  const guest = live.me?.role === "guest"

  const id = room?.id ?? project?.id
  const archivedProjects = new Set(live.project.filter(p => p.archived).map(p => p.id))
  const totalAsks = useOpenNeeds(live).length
  const hereAsks =
    guest || (!room && project?.archived)
      ? 0
      : room
        ? live.quest.filter(q => q.room === room.id && needs(q) && !archivedProjects.has(q.project)).length
        : project
          ? live.quest.filter(q => q.project === project.id && needs(q)).length
          : 0
  const hereRunning =
    room
      ? live.quest.filter(q => q.room === room.id && busy(q) && !archivedProjects.has(q.project)).length
      : project
        ? live.quest.filter(q => q.project === project.id && busy(q)).length
        : 0

  const inSpace = route.at === "w" || route.at === "r"
  const elsewhereAsks = Math.max(0, totalAsks - hereAsks)
  const worldBadge = inSpace && (view === "chat" || view === "board" || view === "quest") ? elsewhereAsks : totalAsks

  const godReading =
    room
      ? room.gods.some(gid => {
          const p = live.project.find(x => x.id === gid && !x.archived)
          const run = p?.halls?.[room.id]
          return !!run && !run.ended
        })
      : !!(project?.god && !project.god.ended)

  if (guest) {
    return (
      <footer className="tabbar mn-phonebar" data-cols="3" aria-label="Navigation">
        <button
          type="button"
          className="mn-ptab"
          aria-current={view === "menu" ? "page" : undefined}
          onClick={() => { feel("switch"); nav("menu") }}
        >
          <ArtIcon name="room" size={18} tone={tone} />
          <span className="mn-ptab-label">Rooms</span>
        </button>
        <button
          type="button"
          className="mn-ptab"
          aria-current={view === "chat" && !!id ? "page" : undefined}
          disabled={!id}
          onClick={() => { feel("switch"); nav(`r/${id}`) }}
        >
          <ArtIcon name="chat" size={18} tone={tone} />
          <span className="mn-ptab-label">Room</span>
          {godReading && <span className="mn-ptab-dot" aria-label="God is reading" />}
        </button>
        <button
          type="button"
          className="mn-ptab"
          aria-current={view === "board" || view === "quest" ? "page" : undefined}
          disabled={!id}
          onClick={() => { feel("switch"); nav(`r/${id}/board`) }}
        >
          <ArtIcon name="quests" size={18} tone={tone} />
          <span className="mn-ptab-label">Quests</span>
          {hereRunning > 0 && <span className="mn-ptab-dot" aria-label={`${hereRunning} running`} />}
        </button>
      </footer>
    )
  }

  const base = `${room ? "r" : "w"}/${id}`
  const cols = 3 + (room ? 0 : 1) + (onOpenInbox ? 1 : 0)

  return (
    <footer className="tabbar mn-phonebar" data-cols={cols} aria-label="Navigation">
      <button
        type="button"
        className="mn-ptab"
        aria-current={view === "menu" || view === "page" ? "page" : undefined}
        onClick={() => { feel("switch"); nav("menu") }}
      >
        <ArtIcon name="citadel" size={18} tone={tone} />
        <span className="mn-ptab-label">Gods</span>
        {worldBadge > 0 && (
          <span
            className="mn-ptab-badge"
            data-tone="you"
            aria-label={`${worldBadge} waiting`}
          >
            {worldBadge}
          </span>
        )}
      </button>

      {!room && (
        <button
          type="button"
          className="mn-ptab"
          aria-current={view === "atlas" ? "page" : undefined}
          disabled={!id}
          onClick={() => { feel("switch"); nav(base) }}
        >
          <ArtIcon name="map" size={18} tone={tone} />
          <span className="mn-ptab-label">Map</span>
        </button>
      )}

      <button
        type="button"
        className="mn-ptab"
        aria-current={view === "chat" && !!id ? "page" : undefined}
        disabled={!id}
        onClick={() => { feel("switch"); nav(room ? base : `${base}/chat`) }}
      >
        <ArtIcon name="chat" size={18} tone={tone} />
        <span className="mn-ptab-label">{room ? "Room" : "God"}</span>
        {godReading && <span className="mn-ptab-dot" aria-label="God is reading" />}
      </button>

      <button
        type="button"
        className="mn-ptab"
        aria-current={view === "board" || view === "quest" ? "page" : undefined}
        disabled={!id}
        onClick={() => { feel("switch"); nav(`${room ? "r" : "w"}/${id}/board`) }}
      >
        <ArtIcon name="quests" size={18} tone={tone} />
        <span className="mn-ptab-label">Quests</span>
        {hereAsks > 0 ? (
          <span className="mn-ptab-badge" data-tone="you" aria-label={`${hereAsks} need you`}>{hereAsks}</span>
        ) : hereRunning > 0 ? (
          <span className="mn-ptab-dot" aria-label={`${hereRunning} running`} />
        ) : null}
      </button>

      {onOpenInbox && (
        <button
          type="button"
          className="mn-ptab"
          aria-current={inboxActive ? "page" : undefined}
          onClick={() => { feel("switch"); onOpenInbox() }}
        >
          <ArtIcon name="inbox" size={18} tone={tone} />
          <span className="mn-ptab-label">Inbox</span>
          {inboxCount > 0 && (
            <span className="mn-ptab-badge" data-tone="you">{inboxCount}</span>
          )}
        </button>
      )}
    </footer>
  )
}
