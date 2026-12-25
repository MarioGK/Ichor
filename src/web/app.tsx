/** The frame of the page: which workspace or room is open, and what shows when there is nothing to show yet. */
import { useEffect } from "react"
import { createRoot } from "react-dom/client"
import type { Project } from "../types.ts"
import { AddWorkspace, clearWaitingProject, isWaitingProject, openAdd } from "./add.tsx"
import { Board } from "./board.tsx"
import { Chat } from "./chat.tsx"
import { Feast } from "./effects.tsx"
import { TipAnnouncer } from "./game/kit.tsx"
import { FolderPage } from "./folder.tsx"
import { HistoryPage } from "./history.tsx"
import { clearNotice, clearWrong, order, useAllTasks, useLive, type State } from "./live.ts"
import { questPath } from "./quest.tsx"
import { QuestPage } from "./questpage.tsx"
import { useNotify } from "./notify.tsx"
import { Rail } from "./rail.tsx"
import { SearchPanel } from "./search.tsx"
import { Servers } from "./servers.tsx"
import { Device, RoomSettings, Workspace } from "./settings.tsx"
import { Share } from "./share.tsx"
import { go, Icon, mark, needs, short, Tile, useNow, useRoute, type Route } from "./ui.tsx"
import "./worker.ts"

// Remember where the person came from before opening a quest page, per workspace or room.
const lastViews = new Map<string, string>()

/** The chat that shows: the one in the address, else the last one, else the first. */
function chosen(live: State, route: Route) {
  const guest = live.me?.role === "guest"
  const explicit = route.at === "w" || route.at === "r"
  let at = route.at, id = route.id
  if (!explicit) {
    let last = ""
    try { last = localStorage.getItem("last") ?? "" } catch {}
    ;[at = "home", id = ""] = last.split("/") as [Route["at"]?, string?]
  }
  const project = !guest && at === "w" ? live.project.find(p => p.id === id && (explicit || !p.archived)) : undefined
  const room = at === "r" ? live.room.find(r => r.id === id && (explicit || !r.archived)) : undefined
  if (project || room) return { project, room }
  const first = guest ? undefined : live.project.filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name))[0]
  return { project: first, room: first ? undefined : live.room.filter(r => !r.archived).sort((a, b) => a.name.localeCompare(b.name))[0] }
}

function App() {
  const live = useLive(), route = useRoute()
  const guest = live.me?.role === "guest"
  const waitingNew = !guest && route.at === "w" && !!route.id
    && !live.project.some(p => p.id === route.id)
    && isWaitingProject(route.id)
  const { project, room } = chosen(live, route)
  const id = room?.id ?? project?.id
  const archivedProjects = new Set(live.project.filter(p => p.archived).map(p => p.id))
  const asks = guest ? 0 : live.quest.filter(q => needs(q) && !archivedProjects.has(q.project)).length
  const hereAsks = guest || (!room && project?.archived) ? 0
    : room ? live.quest.filter(q => q.room === room.id && needs(q) && !archivedProjects.has(q.project)).length
    : project ? live.quest.filter(q => q.project === project.id && needs(q)).length
    : 0
  const elsewhereAsks = Math.max(0, asks - hereAsks)
  const page = route.at === "servers" && !guest ? "servers"
    : route.at === "folder" && !guest ? "folder"
    : route.at === "settings" ? "settings"
    : route.view === "setup" && id ? "setup"
    : route.at === "w" && route.view === "history" && !guest && project ? "history"
    : "chat"
  const base = room ? `r/${room.id}` : project ? `w/${project.id}` : ""
  if (live.seen && base && (route.at === "w" || route.at === "r") && route.id === id && route.view !== "quest" && route.view !== "setup") {
    lastViews.set(base, route.view || "chat")
  }
  const questOpen = live.seen && !guest && route.view === "quest" && !!(project || room)
  const prevView = base ? lastViews.get(base) : undefined
  const backTo = prevView === "board" || prevView === "leaders" || prevView === "tavern" || prevView === "history" ? `${base}/${prevView}` : base
  const backLabel = prevView === "board" ? "Back to the quest board" : prevView === "leaders" ? "Back to Leaders" : prevView === "tavern" ? "Back to the tavern" : prevView === "history" ? "Back to History" : room ? "Back to the room" : "Back to the God"
  const backShort = prevView === "board" ? "Board" : prevView === "leaders" ? "Leaders" : prevView === "tavern" ? "Tavern" : prevView === "history" ? "History" : room ? "Room" : "God"
  // A phone shows one thing at a time.
  const view = route.at === "menu" ? "menu" : page !== "chat" ? "page" : questOpen ? "quest" : ["board", "leaders", "tavern"].includes(route.view) ? "board" : "chat"

  useNotify({ live, route, page, view, project, room, asks })
  useEffect(() => {
    if (!live.seen || guest) return
    if (route.at === "settings" && route.id === "add") {
      location.replace("#settings")
      openAdd()
    }
  }, [live.seen, guest, route.at, route.id])
  useEffect(() => {
    if (route.at === "w" && route.id && live.project.some(p => p.id === route.id)) {
      clearWaitingProject(route.id)
    }
  }, [route.at, route.id, live.project])
  useEffect(() => { document.title = asks ? `(${asks}) Ichor` : "Ichor" }, [asks])
  useEffect(() => {
    if ((route.at === "w" && project && !project.archived && route.id === id) || (route.at === "r" && room && !room.archived && route.id === id)) {
      try { localStorage.setItem("last", `${route.at}/${id}`) } catch {}
    }
  }, [route, id, project?.archived, room?.archived])
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      // Alt and a number opens a workspace, Escape leaves what lies over the chat.
      if (e.altKey && /^Digit[1-9]$/.test(e.code)) {
        const p = live.project.filter(x => !x.archived).sort((a, b) => a.name.localeCompare(b.name))[Number(e.code.slice(5)) - 1]
        if (p) { e.preventDefault(); go(`w/${p.id}`) }
      } else if (e.key === "Escape" && !e.defaultPrevented && !(e.target as Element | null)?.closest?.("input, textarea, select")) {
        if (questOpen) go(backTo)
        else if (route.at === "folder") go(route.id ? "folder" : "")
        else if (route.view && route.view !== "chat") go(`${route.at}/${route.id}`)
        else if (route.at === "servers" || route.at === "settings") go("")
      }
    }
    addEventListener("keydown", keys)
    return () => removeEventListener("keydown", keys)
  }, [live.project, route, questOpen, backTo])

  if (!live.seen) return <Gate live={live} />

  return <div className="app" data-page={page} data-view={view}>
    <Rail route={route} current={page === "chat" || page === "setup" || page === "history" ? id : undefined} />
    {page === "servers" ? <main><Servers /></main>
      : page === "folder" && !guest ? <main><FolderPage key={route.id} path={route.id} /></main>
      : page === "settings" ? <main><Device /></main>
      : page === "setup" ? <main>{room ? <RoomSettings room={room} /> : project && !guest ? <Workspace key={project.id} p={project} /> : null}</main>
      : page === "history" && project && !guest ? <main><HistoryRoute key={project.id} project={project} /></main>
      : waitingNew ? <main className="center"><div className="hello"><img src={mark} alt="" width={88} height={88} /><p role="status">Opening your new workspace…</p></div></main>
      : questOpen ? <QuestPage key={route.quest} project={project} room={room} questId={route.quest} target={route.target} backTo={backTo} backLabel={backLabel} backShort={backShort} />
      : project || room ? <Chat key={id} project={project} room={room} focus={route.view === "chat" && route.quest ? route.quest : undefined} /> : <main className="center">{guest ? <NoRooms /> : <Welcome archived={live.project.filter(p => p.archived).sort((a, b) => a.name.localeCompare(b.name))} />}</main>}
    {page === "chat" && !waitingNew && (project || room) && <aside aria-label="Quest board"><Board project={project} room={room} view={route.view} quest={route.quest} /></aside>}
    <footer className="tabbar">
      <button aria-current={view === "menu" ? "page" : undefined} onClick={() => go("menu")}>
        <Icon name="list" />{guest ? "Rooms" : "Gods"}
        {!guest && elsewhereAsks > 0 && <i className="tab-dot" role="img" aria-label={`${elsewhereAsks} waiting in other spaces`} title={`${elsewhereAsks} waiting in other spaces`} />}
      </button>
      <button aria-current={view === "chat" && id ? "page" : undefined} disabled={!id} onClick={() => go(`${room ? "r" : "w"}/${id}`)}><Icon name="chat" />{room || guest ? "Room" : "God"}</button>
      <button aria-current={view === "board" || view === "quest" ? "page" : undefined} disabled={!id} onClick={() => go(`${room ? "r" : "w"}/${id}/board`)}><Icon name="quests" />Quests{hereAsks > 0 && <b className="count">{hereAsks}</b>}</button>
    </footer>
    <Notices live={live} />
    <Share live={live} />
    <SearchPanel project={project} room={room} />
    <AddWorkspace />
    <TipAnnouncer />
    <Feast />
  </div>
}

/** What stands between the person and the page: opening, locked, or no connection from the start. */
function Gate({ live }: { live: State }) {
  return <div className="gate">
    <img src={mark} alt="" width={132} height={132} />
    <h1>ICHOR</h1>
    {live.state === "noroom" ? <NoRooms />
      : live.state === "locked" ? <><p>Only you and the people you invite get in here.</p><a className="button go" href="/auth/login">Sign in with TerraScale</a></>
      : <p role="status">{live.state === "closed" ? "No connection. Trying again." : "Opening Ichor"}</p>}
  </div>
}

function NoRooms() {
  return <div className="hello"><h2>No room yet</h2><p>You are signed in, but you are in no room. Ask the owner for an invitation link.</p>
    <form method="post" action="/auth/logout"><button>Sign out</button></form></div>
}

function Welcome({ archived }: { archived: Project[] }) {
  if (archived.length) {
    return <div className="hello">
      <img src={mark} alt="" width={96} height={96} />
      <h2>Every workspace is archived</h2>
      <p>Nothing runs for an archived workspace. Bring one back, or add a new one.</p>
      <ul className="archive-list">
        {archived.map(x => <li key={x.id}>
          <Tile kind="workspace" id={x.id} size={32} surface="plate" />
          <span><a href={`#w/${x.id}`}><b>{x.name}</b></a>{x.archived ? <small>Archived {short(x.archived)}</small> : null}</span>
          <div className="orders">
            <button className={archived.length === 1 ? "go" : undefined} onClick={() => order("project", { id: x.id, archived: false })}>Bring back</button>
          </div>
        </li>)}
      </ul>
      <button type="button" onClick={() => openAdd()}>Add a workspace</button>
    </div>
  }
  return <div className="hello">
    <img src={mark} alt="" width={96} height={96} />
    <h2>No workspace yet</h2>
    <p>A workspace is one repository and its God. Add a repository to start.</p>
    <button type="button" className="go" onClick={() => openAdd()}>Add a workspace</button>
  </div>
}

function Notices({ live }: { live: State }) {
  return <div className="notices">
    {live.state === "locked" && <p role="alert">You are signed out. This is what was there last. <a href="/auth/login">Sign in with TerraScale</a></p>}
    {live.state === "noroom" && <p role="alert">You are in no room any more. This is what was there last.</p>}
    {live.state === "closed" && <p role="status">No connection. This is what was there last. Trying again.</p>}
    {live.state === "open" && live.store && !live.store.ok && <p role="status" title={live.store.why}>The store does not answer. Changes are kept and sent later.</p>}
    {live.update && <p role="status">A new version is ready. <button onClick={() => location.reload()}>Reload</button></p>}
    {live.note && <p className="calm" role="status"><span>{live.note}</span><button type="button" className="icon-button notice-dismiss" aria-label="Dismiss notice" onClick={clearNotice}><Icon name="close" size={14} /></button></p>}
    {live.wrong && <p className="wrong" role="alert"><span>{live.wrong}</span><button type="button" className="icon-button notice-dismiss" aria-label="Dismiss error" onClick={clearWrong}><Icon name="close" size={14} /></button></p>}
  </div>
}

function HistoryRoute({ project }: { project: Project }) {
  const live = useLive()
  const tasks = useAllTasks()
  const tick = useNow()
  const hasRunning = live.quest.some(q => q.project === project.id && q.state !== "delivered" && q.state !== "stopped")
  const now = hasRunning ? Math.floor(tick / 5_000) * 5_000 : undefined
  return <HistoryPage
    project={project}
    quests={live.quest}
    tasks={tasks}
    now={now}
    picture={<Tile kind="workspace" id={project.id} size={36} />}
    onBack={() => go(`w/${project.id}`)}
    questHref={q => `#${questPath(q as Parameters<typeof questPath>[0])}`}
  />
}

createRoot(document.getElementById("app")!).render(<App />)
