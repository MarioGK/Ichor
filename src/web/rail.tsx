/** The menu: workspaces like the chats of a messenger, rooms below, then Servers and Settings. */
import { useEffect, useState } from "react"
import { plain } from "../blocks.ts"
import { spaceLine } from "../status.ts"
import type { Project, Room } from "../types.ts"
import dark from "./brand/wordmark.svg"
import light from "./brand/wordmark-light.svg"
import { order, useLive, type State } from "./live.ts"
import { projectSummary, roomSummary, useRailOrder } from "./order.ts"
import { QuotaEntry } from "./quota-entry.tsx"
import { SearchTrigger } from "./search.tsx"
import { busy, go, Icon, needs, short, Tile, type Route } from "./ui.tsx"

const Wordmark = () => <picture className="wordmark"><source srcSet={light} media="(prefers-color-scheme: light)" /><img src={dark} alt="Ichor" width={104} height={30} /></picture>

export const status = (p: Project, live: State) => {
  const quests = live.quest.filter(q => q.project === p.id)
  const reading = (p.god && !p.god.ended ? 1 : 0) + Object.values(p.halls ?? {}).filter(r => !r.ended).length
  return { ask: quests.filter(needs).length, work: quests.filter(busy).length + reading }
}
export const snippet = (m: State["message"][number], live: Pick<State, "quest" | "project">) => plain(m.text, {
  brackets: m.from === "god",
  questTitle: n => live.quest.find(q => q.project === m.project && q.n === n)?.title,
  workspace: live.project.find(p => p.id === m.project)?.name,
}).slice(0, 80)

/** Half-minute clock for "Delivered N min ago" lines without ticking every second. */
function useHalfMinute(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const bump = () => setNow(Date.now())
    const timer = setInterval(bump, 30_000)
    const onVisible = () => { if (!document.hidden) bump() }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])
  return now
}

export function Rail({ route, current }: { route: Route; current?: string }) {
  const live = useLive()
  const now = useHalfMinute()
  const guest = live.me?.role === "guest"
  const [adding, setAdding] = useState<"room">()
  const { projects, rooms, listProps } = useRailOrder(live, route)
  const archivedProjects = new Set(live.project.filter(p => p.archived).map(p => p.id))
  const archivedRooms = new Set(live.room.filter(r => r.archived).map(r => r.id))
  const projectById = new Map(live.project.map(p => [p.id, p]))
  const away = live.server.filter(s => s.on && s.load && !s.load.online && !s.rented).length
  const awake = live.server.filter(s => s.on && s.load?.online).length

  const row = (
    kind: "workspace" | "room",
    id: string,
    to: string,
    name: string,
    second: string,
    at: number | undefined,
    ask: number,
    work: number,
    shortcut?: number,
  ) =>
    <li key={id}><button className="row-chat" aria-current={current === id ? "page" : undefined} aria-keyshortcuts={shortcut ? `Alt+${shortcut}` : undefined} onClick={() => go(to)}>
      <Tile kind={kind} id={id} surface={current === id ? "raise" : "ground"} />
      <span className="row-body">
        <span className="row-top">
          <b>{name}</b>
          <span className="row-top-right">{at ? <time>{short(at)}</time> : <time />}{shortcut !== undefined && <kbd className="row-key" aria-hidden="true">{shortcut}</kbd>}</span>
        </span>
        <span className="row-bottom">
          <small data-ask={ask > 0 || undefined} title={second}>{second}</small>
          {(ask || work) ? <i className="dot" data-ask={ask > 0 || undefined} title={ask ? "Needs you" : "Work runs"} aria-label={ask ? "Needs you" : "Work runs"} role="img" /> : null}
        </span>
      </span>
    </button></li>

  return <nav className="rail" aria-label="Ichor">
    <header><Wordmark />{live.state !== "open" && <small className="ask">Connecting</small>}</header>
    <SearchTrigger />
    <div className="rail-list" {...listProps}>
      {!guest && <div className="section"><h2>Gods</h2></div>}
      {!guest && <ul>{projects.map((p, i) => {
        const s = projectSummary(p, live, archivedRooms)
        const m = s.lastMessage
        const line = spaceLine({ quests: s.quests, live: !!p.live, reading: s.reading, lastWroteAt: s.lastWroteAt, now, guest, archived: !!p.archived })
        const fallback = m ? `${m.from === "you" ? "You: " : ""}${snippet(m, live) || "Attached a file"}` : "Nothing yet"
        return row("workspace", p.id, `w/${p.id}`, p.name, line ? line.text : fallback, m?.at, s.ask, s.work, i < 9 ? i + 1 : undefined)
      })}</ul>}
      {!guest && <button className="quiet add" onClick={() => go("settings/add")}><Icon name="plus" size={15} />Add a workspace</button>}
      {(rooms.length > 0 || !guest) && <div className="section"><h2>Rooms</h2>{!guest && <button className="icon-button" aria-label="New room" title="New room" aria-expanded={!!adding} onClick={() => setAdding(adding ? undefined : "room")}><Icon name="plus" size={15} /></button>}</div>}
      {adding && <NewRoom projects={projects} done={() => setAdding(undefined)} />}
      <ul>{rooms.map((r: Room) => {
        const s = roomSummary(r, live, archivedProjects, projectById)
        const m = s.lastMessage
        const who = m && (m.from === "god" ? "God" : m.by === live.me?.id ? "You" : live.user.find(u => u.id === m.by)?.name)
        const line = spaceLine({
          quests: s.quests,
          live: id => !!projectById.get(id)?.live,
          reading: s.reading,
          lastWroteAt: s.lastWroteAt,
          now,
          guest,
          archived: !!r.archived,
          archivedProjects,
        })
        const fallback = m ? `${who ? `${who}: ` : ""}${snippet(m, live) || "Attached a file"}` : "Nothing yet"
        return row("room", r.id, `r/${r.id}`, r.name, line ? line.text : fallback, m?.at, s.ask, s.work)
      })}</ul>
    </div>
    <footer>
      {!guest && <button className="row-page" aria-current={route.at === "folder" ? "page" : undefined} onClick={() => go("folder")}><Icon name="folder" />God's folder{live.home?.state === "offline" ? <small data-ask="">{live.home.pending ? `${live.home.pending} waiting` : "Offline"}</small> : live.home?.pending ? <small>{live.home.pending} waiting</small> : null}</button>}
      {!guest && <button className="row-page" aria-current={route.at === "servers" ? "page" : undefined} onClick={() => go("servers")}><Icon name="server" />Servers<small data-ask={away > 0 || undefined}>{away ? `${away} away` : awake ? `${awake} awake` : ""}</small></button>}
      {!guest && <QuotaEntry />}
      <button className="row-page" aria-current={route.at === "settings" ? "page" : undefined} onClick={() => go("settings")}><Icon name="gear" />Settings</button>
    </footer>
  </nav>
}

function NewRoom({ projects, done }: { projects: Project[]; done: () => void }) {
  return <form className="stack boxed" onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); done() } }} onSubmit={e => {
    e.preventDefault()
    const form = new FormData(e.currentTarget), name = String(form.get("name")).trim()
    if (name && order("room", { name, gods: form.getAll("god") })) done()
  }}>
    <input name="name" autoFocus required maxLength={60} placeholder="Name of the room" aria-label="Name of the room" />
    <fieldset><legend>Gods in it</legend>{projects.map((p, i) => <label key={p.id} className="check"><input type="checkbox" name="god" value={p.id} defaultChecked={!i} /><Tile kind="workspace" id={p.id} size={20} surface="plate" /><span>{p.name}</span></label>)}</fieldset>
    <div className="orders"><button className="go">Make the room</button><button type="button" onClick={done}>Cancel</button></div>
  </form>
}
