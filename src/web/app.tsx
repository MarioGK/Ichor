/** The frame of the page: which workspace or room is open, and what shows when there is nothing to show yet. */
import { useEffect, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import type { Project, Room } from "../types.ts"
import { AtlasHost } from "./atlas/host.tsx"
import { escapeTarget, resolveView } from "./atlas/route.ts"
import { markChatSeen } from "./atlas/seen.ts"
import { Board } from "./board.tsx"
import { Chat } from "./chat.tsx"
import { Feast } from "./effects.tsx"
import { FolderPage } from "./folder.tsx"
import { HistoryPage } from "./history.tsx"
import { clearNotice, clearWrong, order, useAllTasks, useLive, type State } from "./live.ts"
import { questPath } from "./quest.tsx"
import { QuestPage } from "./questpage.tsx"
import { useNotify } from "./notify.tsx"
import { Rail } from "./rail.tsx"
import { type RouteName } from "./routes.ts"
import { SearchPanel } from "./search.tsx"
import { Servers } from "./servers.tsx"
import { Device, RoomSettings, Workspace } from "./settings.tsx"
import { Share } from "./share.tsx"
import { go, Icon, mark, needs, short, Tile, useNow, useRoute, type Route } from "./ui.tsx"
import "./worker.ts"

// Remember where the person came from before opening a quest page, per workspace or room.
const lastViews = new Map<string, string>()
const loadAtlas = () => import("./atlas/index.tsx")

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

type PageContext = {
  live: State
  route: Route
  guest: boolean
  project?: Project
  room?: Room
  id?: string
  showAtlas: boolean
  atlas: boolean
  backTo: string
  backLabel: string
  backShort: string
}

const renderChatOrEmpty = ({ live, route, guest, project, room, id }: PageContext): ReactNode =>
  project || room
    ? <Chat key={id} project={project} room={room} focus={route.view === "chat" && route.quest ? route.quest : undefined} />
    : <main className="center">{guest ? <NoRooms /> : <Welcome archived={live.project.filter(p => p.archived).sort((a, b) => a.name.localeCompare(b.name))} />}</main>

const renderHomeOrAtlas = (ctx: PageContext): ReactNode =>
  ctx.showAtlas && ctx.project ? <AtlasHost key={ctx.project.id} project={ctx.project} load={loadAtlas} />
    : ctx.atlas ? null
    : renderChatOrEmpty(ctx)

/** Every routed page is chosen strictly through a Record keyed by the names in `routes.ts`. */
const pageRenderers: Record<RouteName, (ctx: PageContext) => ReactNode> = {
  home: renderHomeOrAtlas,
  menu: renderHomeOrAtlas,
  "workspace-atlas": renderHomeOrAtlas,
  "workspace-chat": renderChatOrEmpty,
  "workspace-board": renderChatOrEmpty,
  "workspace-leaders": renderChatOrEmpty,
  "workspace-tavern": renderChatOrEmpty,
  "workspace-history": ({ project }) => <main><HistoryRoute key={project!.id} project={project!} /></main>,
  "workspace-quest": ({ route, project, backTo, backLabel, backShort }) =>
    <QuestPage key={route.quest} project={project} questId={route.quest} target={route.target} backTo={backTo} backLabel={backLabel} backShort={backShort} />,
  "workspace-setup": ({ project }) => <main><Workspace key={project!.id} p={project!} /></main>,
  "room-chat": renderChatOrEmpty,
  "room-board": renderChatOrEmpty,
  "room-quest": ({ route, project, room, backTo, backLabel, backShort }) =>
    <QuestPage key={route.quest} project={project} room={room} questId={route.quest} target={route.target} backTo={backTo} backLabel={backLabel} backShort={backShort} />,
  "room-setup": ({ room }) => <main><RoomSettings room={room!} /></main>,
  servers: () => <main><Servers /></main>,
  folder: ({ route }) => <main><FolderPage key={route.id} path={route.id} /></main>,
  "folder-file": ({ route }) => <main><FolderPage key={route.id} path={route.id} /></main>,
  settings: ({ route }) => <main><Device section={route.id} /></main>,
}

function App() {
  const live = useLive(), route = useRoute()
  const guest = live.me?.role === "guest"
  const { project, room } = chosen(live, route)
  const archivedProjects = new Set(live.project.filter(p => p.archived).map(p => p.id))
  const asks = guest ? 0 : live.quest.filter(q => needs(q) && !archivedProjects.has(q.project)).length
  const hereAsks = guest || (!room && project?.archived) ? 0
    : room ? live.quest.filter(q => q.room === room.id && needs(q) && !archivedProjects.has(q.project)).length
    : project ? live.quest.filter(q => q.project === project.id && needs(q)).length
    : 0
  const elsewhereAsks = Math.max(0, asks - hereAsks)
  const { id, activeRoute, page, questOpen, atlas, view, showAtlas, showBoard, backTo, backLabel, backShort } = resolveView({
    route, seen: live.seen, guest, project, room, lastViews,
  })
  const workspaceTabs = !guest && !!project && !room
  const chatShown = live.seen && workspaceTabs && (view === "chat" || (view === "board" && typeof innerWidth === "number" && innerWidth >= 1180))
  const lastGodAt = chatShown && project
    ? live.message.reduce((max, m) => (m.project === project.id && !m.room && m.from === "god" && !m.quest && m.at > max ? m.at : max), 0)
    : 0

  useNotify({ live, route, page, view, project, room, asks })
  useEffect(() => { if (chatShown && project) markChatSeen(project.id, lastGodAt) }, [chatShown, project?.id, lastGodAt])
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
        const dest = escapeTarget(route, questOpen, backTo)
        if (dest !== undefined) go(dest)
      }
    }
    addEventListener("keydown", keys)
    return () => removeEventListener("keydown", keys)
  }, [live.project, route, questOpen, backTo])

  if (!live.seen) return <Gate live={live} />

  const mainContent = pageRenderers[activeRoute]({ live, route, guest, project, room, id, showAtlas, atlas, backTo, backLabel, backShort })

  return <div className="app" data-page={page} data-view={view}>
    <Rail route={route} current={page === "chat" || page === "setup" || page === "history" ? id : undefined} />
    {mainContent}
    {showBoard && <aside aria-label="Quest board"><Board project={project} room={room} view={route.view} quest={route.quest} /></aside>}
    {workspaceTabs && (view === "chat" || view === "board") && <a className="button quiet to-map" href={`#w/${project.id}`}><Icon name="back" size={16} />Map</a>}
    <footer className="tabbar">
      <button aria-current={view === "menu" ? "page" : undefined} onClick={() => go("menu")}>
        <Icon name="list" />{guest ? "Rooms" : "Gods"}
        {!guest && elsewhereAsks > 0 && <i className="tab-dot" role="img" aria-label={`${elsewhereAsks} waiting in other spaces`} title={`${elsewhereAsks} waiting in other spaces`} />}
      </button>
      {workspaceTabs ? <>
        <button aria-current={view === "atlas" ? "page" : undefined} onClick={() => go(`w/${project.id}`)}><Icon name="map" />Map{hereAsks > 0 && <b className="count">{hereAsks}</b>}</button>
        <button aria-current={view === "chat" ? "page" : undefined} onClick={() => go(`w/${project.id}/chat`)}><Icon name="chat" />God</button>
        <button aria-current={view === "board" || view === "quest" ? "page" : undefined} onClick={() => go(`w/${project.id}/board`)}><Icon name="quests" />List</button>
      </> : <>
        <button aria-current={view === "chat" && id ? "page" : undefined} disabled={!id} onClick={() => go(`${room ? "r" : "w"}/${id}`)}><Icon name="chat" />{room || guest ? "Room" : "God"}</button>
        <button aria-current={view === "board" || view === "quest" ? "page" : undefined} disabled={!id} onClick={() => go(`${room ? "r" : "w"}/${id}/board`)}><Icon name="quests" />Quests{hereAsks > 0 && <b className="count">{hereAsks}</b>}</button>
      </>}
    </footer>
    <Notices live={live} />
    <Share live={live} />
    <SearchPanel project={project} room={room} />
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
      <p>Nothing runs for an archived workspace. Bring one back, or open Settings to add a new one.</p>
      <ul className="archive-list">
        {archived.map(x => <li key={x.id}>
          <Tile kind="workspace" id={x.id} size={32} surface="plate" />
          <span><a href={`#w/${x.id}`}><b>{x.name}</b></a>{x.archived ? <small>Archived {short(x.archived)}</small> : null}</span>
          <div className="orders">
            <button className={archived.length === 1 ? "go" : undefined} onClick={() => order("project", { id: x.id, archived: false })}>Bring back</button>
          </div>
        </li>)}
      </ul>
      <a className="button" href="#settings">Open Settings</a>
    </div>
  }
  return <div className="hello">
    <img src={mark} alt="" width={96} height={96} />
    <h2>No workspace yet</h2>
    <p>A workspace is one repository and its God. Give the address of a Git repository to start.</p>
    <form className="stack" onSubmit={e => { e.preventDefault(); order("project", { url: String(new FormData(e.currentTarget).get("url")).trim() }) }}>
      <input name="url" required autoFocus placeholder="https://github.com/you/app" aria-label="Address of the repository" autoCapitalize="none" spellCheck={false} />
      <button className="go">Add the workspace</button>
    </form>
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
