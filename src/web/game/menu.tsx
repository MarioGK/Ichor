/**
 * Menu at the side (desktop & phone #menu) and truthful bottom bar on the phone.
 * Drop-in replacement for src/web/rail.tsx and app.tsx's phone tabbar.
 *
 * - Each God has its picture (logo or SigilFrame) and one true sentence ("3 being built, 1 needs you").
 * - What needs the owner always rises to the top.
 * - Footer order: Servers, Quota (dedicated slot between Servers and Settings), Settings.
 * - Phone bottom bar: at most 5 tabs showing real numbers (needs you, running, away servers).
 */
import { useEffect, useMemo, useState } from "react"
import type { Project, Room, Task } from "../../types.ts"
import dark from "../brand/wordmark.svg"
import light from "../brand/wordmark-light.svg"
import { feel } from "../effects/feel.ts"
import { order, useAllTasks, useLive, type State } from "../live.ts"
import { shortModel } from "../promises.tsx"
import { busy, go, Icon, needs, short, WorkspaceLogo, type Route } from "../ui.tsx"
import { Button, Plate, Sheet, SigilFrame, Tag, useClock } from "./kit.tsx"
import { openSearch, SearchTrigger } from "./search.tsx"
import { activeDoingAll, godSigilNumber, projectGodGlance, sortGods } from "./world.tsx"
import "./menu.css"

export const QUOTA_EVENT = "ichor:open-quota"

/** Kept exported with identical signature to src/web/rail.tsx for drop-in compatibility. */
export const status = (p: Project, live: State) => {
  const quests = live.quest.filter(q => q.project === p.id)
  const reading = (p.god && !p.god.ended ? 1 : 0) + Object.values(p.halls ?? {}).filter(r => !r.ended).length
  return { ask: quests.filter(needs).length, work: quests.filter(busy).length + reading }
}

const latestMessage = (live: State, match: (m: State["message"][number]) => boolean) =>
  live.message.reduce<State["message"][number] | undefined>((a, m) => (match(m) && (!a || m.at > a.at) ? m : a), undefined)

const snippet = (text: string) =>
  text.replace(/[*`#>]|\[|\]\([^)]*\)/g, "").replace(/\s+/g, " ").trim().slice(0, 72)

function Wordmark() {
  return (
    <picture className="mn-wordmark">
      <source srcSet={light} media="(prefers-color-scheme: light)" />
      <img src={dark} alt="Ichor" width={104} height={30} />
    </picture>
  )
}

function NavIcon({ kind, size = 17 }: { kind: "world" | "quota" | "search"; size?: number }) {
  const d =
    kind === "world"
      ? "M12 2.5L21.5 12 12 21.5 2.5 12z M12 7v10 M7 12h10"
      : kind === "quota"
        ? "M4 18h16 M6 14V9 M12 14V5 M18 14v-3"
        : "M10.5 4a6.5 6.5 0 100 13 6.5 6.5 0 000-13z M15.5 15.5L20.5 20.5"
  return (
    <svg className="gk-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d={d} />
    </svg>
  )
}

function GodPicture({ p, tone, active, surface }: { p: Project; tone: "run" | "you" | "wait" | "done" | "bad" | "calm"; active: boolean; surface: "ground" | "raise" }) {
  if (p.logo?.show?.id) {
    return <WorkspaceLogo projectId={p.id} logoId={p.logo.show.id} size={38} surface={surface} />
  }
  return <SigilFrame sigil={godSigilNumber(p.id)} kind="workspace" tone={tone} size={38} active={active} />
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
  /** Plug in the Quota dialog from the quota quest; if omitted, shows built-in limits summary sheet. */
  onOpenQuota?: () => void
  quotaSummary?: string
  quotaAlert?: boolean
  onGo?: (to: string) => void
}

export function Menu({
  route,
  current,
  live: propLive,
  tasks: propTasks,
  now: propNow,
  onOpenQuota,
  quotaSummary,
  quotaAlert,
  onGo,
}: MenuProps) {
  const liveStore = useLive()
  const tasksStore = useAllTasks()
  const live = propLive ?? liveStore
  const tasks = propTasks ?? tasksStore
  const now = useClock(propNow)
  const nav = onGo ?? go
  const guest = live.me?.role === "guest"

  const [addingRoom, setAddingRoom] = useState(false)
  const [quotaSheetOpen, setQuotaSheetOpen] = useState(false)

  // Listen for Search -> "open quota" event when no external quota handler is wired yet.
  useEffect(() => {
    const onEv = () => {
      if (onOpenQuota) onOpenQuota()
      else setQuotaSheetOpen(true)
    }
    window.addEventListener(QUOTA_EVENT, onEv)
    return () => window.removeEventListener(QUOTA_EVENT, onEv)
  }, [onOpenQuota])

  const projects = useMemo(
    () => (guest ? [] : live.project.filter(p => !p.archived)),
    [guest, live.project],
  )
  const projectMap = useMemo(() => new Map(projects.map(p => [p.id, p])), [projects])

  const sortedGods = useMemo(
    () => sortGods(projects.map(p => projectGodGlance(p, live, tasks, now))),
    [projects, live, tasks, now],
  )

  const sortedRooms = useMemo(() => {
    const active = (id: string) => !live.project.find(p => p.id === id)?.archived
    return live.room
      .filter(r => !r.archived)
      .map(r => {
        const ask = guest ? 0 : live.quest.filter(q => q.room === r.id && needs(q) && active(q.project)).length
        const reading = r.gods.filter(id => {
          const p = live.project.find(x => x.id === id && !x.archived)
          const run = p?.halls?.[r.id]
          return !!run && !run.ended
        }).length
        const work = live.quest.filter(q => q.room === r.id && busy(q) && active(q.project)).length + reading
        const m = latestMessage(live, msg => msg.room === r.id)
        const who = m && (m.from === "god" ? "God" : m.by === live.me?.id ? "You" : live.user.find(u => u.id === m.by)?.name)
        const second =
          ask > 0 && work > 0 ? `${work} being built, ${ask === 1 ? "1 needs you" : `${ask} need you`}`
          : ask > 0 ? (ask === 1 ? "1 needs you" : `${ask} need you`)
          : work > 0 ? `${work} being built`
          : m ? `${who ? `${who}: ` : ""}${snippet(m.text) || "Attached a file"}`
          : "Quiet"
        return { room: r, ask, work, second, at: m?.at }
      })
      .sort((a, b) => {
        if (b.ask !== a.ask) return b.ask - a.ask
        if (b.work !== a.work) return b.work - a.work
        return a.room.name.localeCompare(b.room.name)
      })
  }, [live, guest])

  const totalAsks = sortedGods.reduce((n, g) => n + g.you.length, 0)
  const totalRunning = sortedGods.reduce((n, g) => n + g.running.length, 0)
  const awayServers = live.server.filter(s => s.on && s.load && !s.load.online && !s.rented).length
  const awakeServers = live.server.filter(s => s.on && s.load?.online).length
  const activeAgents = useMemo(() => activeDoingAll(live, tasks, now).length, [live, tasks, now])

  const mainSettings = live.settings.find(s => s.id === "main")
  const activeLimits = useMemo(
    () => (mainSettings?.limits ?? []).filter(l => l.until > now),
    [mainSettings?.limits, now],
  )
  const computedQuotaSummary =
    quotaSummary ?? (activeLimits.length > 0 ? `${activeLimits.length} limited` : "OK")
  const hasQuotaAlert = quotaAlert ?? activeLimits.length > 0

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

      <div className="mn-scroll">
        {/* World overview button when owner has more than one God */}
        {!guest && sortedGods.length > 1 && (
          <button
            type="button"
            className="mn-world-btn"
            data-tone={totalAsks > 0 ? "you" : totalRunning > 0 ? "run" : "calm"}
            aria-current={isWorldPage ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("")
            }}
          >
            <NavIcon kind="world" size={18} />
            <span className="mn-world-body">
              <span>All Gods</span>
              <span className="mn-world-sub">
                {totalAsks > 0
                  ? `${totalAsks} need you · ${totalRunning} building`
                  : totalRunning > 0
                    ? `${totalRunning} building across ${sortedGods.length} Gods`
                    : `${sortedGods.length} Gods ready`}
              </span>
            </span>
            {totalAsks > 0 ? (
              <span className="mn-badge" data-tone="you">{totalAsks}</span>
            ) : totalRunning > 0 ? (
              <span className="mn-badge" data-tone="run">{totalRunning}</span>
            ) : null}
          </button>
        )}

        {/* GODS (needs-you first!) */}
        {!guest && (
          <>
            <div className="mn-sec-head">
              <h2>Gods</h2>
              <span className="gk-num" style={{ fontSize: 11, color: "var(--dim)" }}>{sortedGods.length}</span>
            </div>
            <ul className="mn-list">
              {sortedGods.map(g => {
                const p = projectMap.get(g.id)!
                const isSelected = current === g.id
                const tone = g.you.length > 0 ? "you" : g.running.length > 0 ? "run" : g.tone
                const latestMsg = latestMessage(live, m => m.project === g.id && !m.room)
                const latestQuestAt = live.quest.reduce((max, q) => (q.project === g.id && q.at > max ? q.at : max), 0)
                const lastAt = Math.max(latestMsg?.at ?? 0, latestQuestAt) || undefined
                return (
                  <li key={g.id}>
                    <button
                      type="button"
                      className="mn-row"
                      data-tone={tone}
                      aria-current={isSelected ? "page" : undefined}
                      onClick={() => {
                        feel("switch")
                        nav(`w/${g.id}`)
                      }}
                    >
                      <GodPicture p={p} tone={tone} active={g.running.length > 0 || (!!p.god && !p.god.ended)} surface={isSelected ? "raise" : "ground"} />
                      <span className="mn-row-body">
                        <span className="mn-row-name">{g.name}</span>
                        <span className="mn-row-line">{g.line}</span>
                      </span>
                      <span className="mn-row-right">
                        {lastAt ? <time className="mn-row-time">{short(lastAt)}</time> : <span />}
                        {g.you.length > 0 ? (
                          <span className="mn-badge" data-tone="you" aria-label={`${g.you.length} need you`}>{g.you.length}</span>
                        ) : g.running.length > 0 ? (
                          <span className="mn-badge" data-tone="run" aria-label={`${g.running.length} running`}>{g.running.length}</span>
                        ) : p.god && !p.god.ended ? (
                          <span className="mn-dot" role="img" aria-label="God is reading" title="God is reading" />
                        ) : null}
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
                nav("settings/add")
              }}
            >
              <Icon name="plus" size={15} />
              <span>Add a workspace</span>
            </button>
          </>
        )}

        {/* ROOMS */}
        {(sortedRooms.length > 0 || !guest) && (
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
                  <Icon name="plus" size={15} />
                </button>
              )}
            </div>
            {addingRoom && <NewRoomForm projects={projects} done={() => setAddingRoom(false)} />}
            <ul className="mn-list">
              {sortedRooms.map(({ room: r, ask, work, second, at }) => {
                const isSelected = current === r.id
                const tone = ask > 0 ? "you" : work > 0 ? "run" : "calm"
                return (
                  <li key={r.id}>
                    <button
                      type="button"
                      className="mn-row"
                      data-tone={tone}
                      aria-current={isSelected ? "page" : undefined}
                      onClick={() => {
                        feel("switch")
                        nav(`r/${r.id}`)
                      }}
                    >
                      <SigilFrame sigil={godSigilNumber(r.id)} kind="room" tone={tone} size={38} active={work > 0} />
                      <span className="mn-row-body">
                        <span className="mn-row-name">{r.name}</span>
                        <span className="mn-row-line">{second}</span>
                      </span>
                      <span className="mn-row-right">
                        {at ? <time className="mn-row-time">{short(at)}</time> : <span />}
                        {ask > 0 ? (
                          <span className="mn-badge" data-tone="you" aria-label={`${ask} need you`}>{ask}</span>
                        ) : work > 0 ? (
                          <span className="mn-badge" data-tone="run" aria-label={`${work} running`}>{work}</span>
                        ) : null}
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
            <Icon name="server" size={17} />
            <span>Servers</span>
            <span
              className="mn-foot-meta"
              data-tone={awayServers > 0 ? "bad" : activeAgents > 0 ? "run" : undefined}
            >
              {awayServers > 0
                ? `${awayServers} away`
                : activeAgents > 0
                  ? `${awakeServers} up · ${activeAgents} active`
                  : awakeServers > 0
                    ? `${awakeServers} awake`
                    : "None"}
            </span>
          </button>
        )}

        {!guest && (
          <button
            type="button"
            className="mn-foot-btn"
            data-slot="quota"
            aria-haspopup="dialog"
            onClick={() => {
              feel("open")
              if (onOpenQuota) onOpenQuota()
              else setQuotaSheetOpen(true)
            }}
          >
            <NavIcon kind="quota" size={17} />
            <span>Quota</span>
            <span className="mn-foot-meta" data-tone={hasQuotaAlert ? "you" : undefined}>
              {computedQuotaSummary}
            </span>
          </button>
        )}

        <button
          type="button"
          className="mn-foot-btn"
          aria-current={route.at === "settings" ? "page" : undefined}
          onClick={() => {
            feel("switch")
            nav("settings")
          }}
        >
          <Icon name="gear" size={17} />
          <span>Settings</span>
        </button>
      </footer>

      {/* Lightweight fallback sheet until the dedicated Quota dialog quest plugs into onOpenQuota */}
      <Sheet
        open={quotaSheetOpen}
        onClose={() => setQuotaSheetOpen(false)}
        title="Model quota & limits"
        subtitle="Active cooldowns across your Gods"
        tone={activeLimits.length > 0 ? "you" : "calm"}
      >
        {activeLimits.length > 0 ? (
          <div className="mn-quota-list">
            {activeLimits.map(l => (
              <div key={l.model} className="mn-quota-row">
                <b>{shortModel(l.model)}</b>
                <Tag tone="you">Cooldown until {short(l.until)}</Tag>
              </div>
            ))}
          </div>
        ) : (
          <p style={{ fontSize: 13.5, color: "var(--dim)" }}>
            All models are within quota right now. No cooldowns active.
          </p>
        )}
      </Sheet>
    </nav>
  )
}

/** Drop-in alias for src/web/rail.tsx */
export const Rail = Menu

function NewRoomForm({ projects, done }: { projects: Project[]; done: () => void }) {
  return (
    <Plate tone="calm" cut="sm" pad="sm">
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
              <SigilFrame sigil={godSigilNumber(p.id)} kind="workspace" size={20} />
              <span>{p.name}</span>
            </label>
          ))}
        </fieldset>
        <div style={{ display: "flex", gap: 8 }}>
          <Button type="submit" kind="main" size="sm">Make room</Button>
          <Button kind="quiet" size="sm" onClick={done}>Cancel</Button>
        </div>
      </form>
    </Plate>
  )
}

// ==========================================================================
// 2. PHONE BOTTOM BAR — At most 5 truthful tabs with tabular counts
// ==========================================================================

export type PhoneBarProps = {
  route: Route
  view: string
  project?: Project
  room?: Room
  live?: State
  tasks?: Task[]
  onGo?: (to: string) => void
  onOpenSearch?: () => void
}

export function PhoneBar({
  route,
  view,
  project,
  room,
  live: propLive,
  tasks: propTasks,
  onGo,
  onOpenSearch,
}: PhoneBarProps) {
  const liveStore = useLive()
  const tasksStore = useAllTasks()
  const live = propLive ?? liveStore
  const tasks = propTasks ?? tasksStore
  const nav = onGo ?? go
  const triggerSearch = onOpenSearch ?? openSearch
  const guest = live.me?.role === "guest"

  const id = room?.id ?? project?.id
  const archivedProjects = new Set(live.project.filter(p => p.archived).map(p => p.id))
  const totalAsks = guest ? 0 : live.quest.filter(q => needs(q) && !archivedProjects.has(q.project)).length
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

  const awayServers = guest ? 0 : live.server.filter(s => s.on && s.load && !s.load.online && !s.rented).length
  const activeAgents = useMemo(() => (guest ? 0 : activeDoingAll(live, tasks).length), [guest, live, tasks])

  if (guest) {
    return (
      <footer className="tabbar mn-phonebar" data-cols="3" aria-label="Navigation">
        <button
          type="button"
          className="mn-ptab"
          aria-current={view === "menu" ? "page" : undefined}
          onClick={() => { feel("switch"); nav("menu") }}
        >
          <Icon name="list" size={18} />
          <span className="mn-ptab-label">Rooms</span>
        </button>
        <button
          type="button"
          className="mn-ptab"
          aria-current={view === "chat" && !!id ? "page" : undefined}
          disabled={!id}
          onClick={() => { feel("switch"); nav(`r/${id}`) }}
        >
          <Icon name="chat" size={18} />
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
          <Icon name="quests" size={18} />
          <span className="mn-ptab-label">Quests</span>
          {hereRunning > 0 && <span className="mn-ptab-badge" data-tone="run">{hereRunning}</span>}
        </button>
      </footer>
    )
  }

  return (
    <footer className="tabbar mn-phonebar" data-cols="5" aria-label="Navigation">
      <button
        type="button"
        className="mn-ptab"
        aria-current={view === "menu" || route.at === "home" ? "page" : undefined}
        onClick={() => { feel("switch"); nav("menu") }}
      >
        <NavIcon kind="world" size={18} />
        <span className="mn-ptab-label">Gods</span>
        {worldBadge > 0 && (
          <span
            className="mn-ptab-badge"
            data-tone="you"
            aria-label={`${worldBadge} waiting in other spaces`}
          >
            {worldBadge}
          </span>
        )}
      </button>

      <button
        type="button"
        className="mn-ptab"
        aria-current={view === "chat" && !!id ? "page" : undefined}
        disabled={!id}
        onClick={() => { feel("switch"); nav(`${room ? "r" : "w"}/${id}`) }}
      >
        <Icon name="chat" size={18} />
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
        <Icon name="quests" size={18} />
        <span className="mn-ptab-label">Quests</span>
        {hereAsks > 0 ? (
          <span className="mn-ptab-badge" data-tone="you" aria-label={`${hereAsks} need you`}>{hereAsks}</span>
        ) : hereRunning > 0 ? (
          <span className="mn-ptab-badge" data-tone="run" aria-label={`${hereRunning} running`}>{hereRunning}</span>
        ) : null}
      </button>

      <button
        type="button"
        className="mn-ptab"
        aria-current={route.at === "servers" ? "page" : undefined}
        onClick={() => { feel("switch"); nav("servers") }}
      >
        <Icon name="server" size={18} />
        <span className="mn-ptab-label">Servers</span>
        {awayServers > 0 ? (
          <span className="mn-ptab-badge" data-tone="bad" aria-label={`${awayServers} servers away`}>{awayServers}</span>
        ) : activeAgents > 0 ? (
          <span className="mn-ptab-badge" data-tone="run" aria-label={`${activeAgents} agents running`}>{activeAgents}</span>
        ) : null}
      </button>

      <button
        type="button"
        className="mn-ptab"
        onClick={() => triggerSearch()}
      >
        <NavIcon kind="search" size={18} />
        <span className="mn-ptab-label">Search</span>
      </button>
    </footer>
  )
}
