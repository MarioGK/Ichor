/** The menu: workspaces like the chats of a messenger, rooms below, then Servers and Settings. */
import { useMemo, useState } from "react"
import { plain } from "../blocks.ts"
import type { Need } from "../needs.ts"
import type { Project, Room } from "../types.ts"
import dark from "./brand/wordmark.svg"
import light from "./brand/wordmark-light.svg"
import { order, useLive, type State } from "./live.ts"
import { liveNeeds, useOpenNeeds } from "./notify.tsx"
import { QuotaEntry } from "./quota-entry.tsx"
import { SearchTrigger } from "./search.tsx"
import { busy, go, Icon, short, Tile, type Route } from "./ui.tsx"

const Wordmark = () => <picture className="wordmark"><source srcSet={light} media="(prefers-color-scheme: light)" /><img src={dark} alt="Ichor" width={104} height={30} /></picture>

/** Groups open needs by workspace, room, and server billing once for the whole menu. */
export function groupNeeds(items: readonly Need[]) {
  const byProject = new Map<string, number>()
  const byRoom = new Map<string, number>()
  let hasMoney = false
  for (const n of items) {
    if (n.room) byRoom.set(n.room, (byRoom.get(n.room) ?? 0) + 1)
    else if (n.project) byProject.set(n.project, (byProject.get(n.project) ?? 0) + 1)
    else if (n.kind === "money") hasMoney = true
  }
  return { byProject, byRoom, hasMoney }
}

export const needCountLabel = (count: number) => count > 1 ? `${count} things need you` : "Needs you"

export const status = (p: Project, live: State) => {
  const quests = live.quest.filter(q => q.project === p.id)
  const reading = (p.god && !p.god.ended ? 1 : 0) + Object.values(p.halls ?? {}).filter(r => !r.ended).length
  const ask = liveNeeds(live).filter(n => !n.room && n.project === p.id).length
  return { ask, work: quests.filter(busy).length + reading }
}
const latest = (live: State, match: (m: State["message"][number]) => boolean) => live.message.reduce<State["message"][number] | undefined>((a, m) => match(m) && (!a || m.at > a.at) ? m : a, undefined)
export const snippet = (m: State["message"][number], live: Pick<State, "quest" | "project">) => plain(m.text, {
  brackets: m.from === "god",
  questTitle: n => live.quest.find(q => q.project === m.project && q.n === n)?.title,
  workspace: live.project.find(p => p.id === m.project)?.name,
}).slice(0, 80)

export function Rail({ route, current }: { route: Route; current?: string }) {
  const live = useLive()
  const guest = live.me?.role === "guest"
  const [adding, setAdding] = useState<"room">()
  const projects = guest ? [] : live.project.filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name))
  const rooms = live.room.filter(r => !r.archived).sort((a, b) => a.name.localeCompare(b.name))
  const away = live.server.filter(s => s.on && s.load && !s.load.online && !s.rented).length
  const awake = live.server.filter(s => s.on && s.load?.online).length

  const openNeedList = useOpenNeeds(live)
  const { byProject, byRoom, hasMoney } = useMemo(() => groupNeeds(openNeedList), [openNeedList])

  const row = (kind: "workspace" | "room", id: string, to: string, name: string, second: string, at: number | undefined, ask: number, work: number) =>
    <li key={id}><button className="row-chat" aria-current={current === id ? "page" : undefined} onClick={() => go(to)}>
      <Tile kind={kind} id={id} surface={current === id ? "raise" : "ground"} />
      <b>{name}</b>{at ? <time>{short(at)}</time> : <time />}
      <small data-ask={ask > 0 || undefined}>{ask ? needCountLabel(ask) : second}</small>
      {(ask || work) ? <i className="dot" data-ask={ask > 0 || undefined} title={ask ? "Needs you" : "Work runs"} aria-label={ask ? "Needs you" : "Work runs"} role="img" /> : <i />}
    </button></li>

  return <nav className="rail" aria-label="Ichor">
    <header><Wordmark />{live.state !== "open" && <small className="ask">Connecting</small>}</header>
    <SearchTrigger />
    <div className="rail-list">
      {!guest && <div className="section"><h2>Gods</h2></div>}
      {!guest && <ul>{projects.map(p => {
        const m = latest(live, m => m.project === p.id && !m.room)
        const reading = (p.god && !p.god.ended ? 1 : 0) + Object.values(p.halls ?? {}).filter(r => !r.ended).length
        const work = live.quest.filter(q => q.project === p.id && busy(q)).length + reading
        const ask = byProject.get(p.id) ?? 0
        return row("workspace", p.id, `w/${p.id}`, p.name, m ? `${m.from === "you" ? "You: " : ""}${snippet(m, live) || "Attached a file"}` : "Nothing yet", m?.at, ask, work)
      })}</ul>}
      {!guest && <button className="quiet add" onClick={() => go("settings/add")}><Icon name="plus" size={15} />Add a workspace</button>}
      {(rooms.length > 0 || !guest) && <div className="section"><h2>Rooms</h2>{!guest && <button className="icon-button" aria-label="New room" title="New room" aria-expanded={!!adding} onClick={() => setAdding(adding ? undefined : "room")}><Icon name="plus" size={15} /></button>}</div>}
      {adding && <NewRoom projects={projects} done={() => setAdding(undefined)} />}
      <ul>{rooms.map((r: Room) => {
        const m = latest(live, m => m.room === r.id), who = m && (m.from === "god" ? "God" : m.by === live.me?.id ? "You" : live.user.find(u => u.id === m.by)?.name)
        const active = (id: string) => !live.project.find(p => p.id === id)?.archived
        const ask = guest ? 0 : (byRoom.get(r.id) ?? 0)
        const reading = r.gods.filter(id => { const p = live.project.find(x => x.id === id && !x.archived); const run = p?.halls?.[r.id]; return !!run && !run.ended }).length
        const work = live.quest.filter(q => q.room === r.id && busy(q) && active(q.project)).length + reading
        return row("room", r.id, `r/${r.id}`, r.name, m ? `${who ? `${who}: ` : ""}${snippet(m, live) || "Attached a file"}` : "Nothing yet", m?.at, ask, work)
      })}</ul>
    </div>
    <footer>
      {!guest && <button className="row-page" aria-current={route.at === "folder" ? "page" : undefined} onClick={() => go("folder")}><Icon name="folder" />God's folder{live.home?.state === "offline" ? <small data-ask="">{live.home.pending ? `${live.home.pending} waiting` : "Offline"}</small> : live.home?.pending ? <small>{live.home.pending} waiting</small> : null}</button>}
      {!guest && <button className="row-page" aria-current={route.at === "servers" ? "page" : undefined} onClick={() => go("servers")}><Icon name="server" />Servers<small data-ask={away > 0 || hasMoney || undefined}>{away ? `${away} away` : hasMoney ? "Needs you" : awake ? `${awake} awake` : ""}</small></button>}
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
