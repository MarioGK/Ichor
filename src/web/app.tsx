/** The frame of the page: which workspace or room is open, and what shows when there is nothing to show yet. */
import { useEffect, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { isOwner } from "../rights.ts"
import type { Project, Room } from "../types.ts"
import { AddWorkspace, clearWaitingProject, isWaitingProject, openAdd } from "./add.tsx"
import { AtlasHost } from "./atlas/host.tsx"
import { escapeTarget, resolveView } from "./atlas/route.ts"
import { markChatSeen } from "./atlas/seen.ts"
import { Feast } from "./effects.tsx"
import { Files } from "./filecard.tsx"
import { Gate, NoRooms, NotFound, Notices, Share, Welcome } from "./game/gate.tsx"
import { TipAnnouncer, ToastStack } from "./game/kit.tsx"
import { later, loadRest } from "./game/later.tsx"
import { Menu, PhoneBar } from "./game/menu.tsx"
import { openSearch, SearchPanel, useJumpSeq } from "./game/search.tsx"
import { World } from "./game/world.tsx"
import { useAllTasks, useLive, type State } from "./live.ts"
import { useNotify, useOpenNeeds } from "./notify.tsx"
import { shownProject } from "./order.ts"
import { resolveNoteRoute, type RouteName } from "./routes.ts"
import { go, mark, questPath, Tile, useNow, useRoute, type Route } from "./ui.tsx"
import "./worker.ts"

// Remember where the person came from before opening a quest page, per workspace or room.
const lastViews = new Map<string, string>()
const loadAtlas = () => import("./atlas/index.tsx")

// The map comes first. Every other page is a file of its own, fetched quietly when the first page stands.
const Chat = later(async () => (await import("./game/chat.tsx")).Chat)
const Board = later(async () => (await import("./game/board.tsx")).Board, "div")
const QuestPage = later(async () => (await import("./game/quest.tsx")).QuestPage)
const HistoryPage = later(async () => (await import("./game/history.tsx")).HistoryPage, "div")
const Servers = later(async () => (await import("./game/servers.tsx")).Servers, "div")
const FolderPage = later(async () => (await import("./folder.tsx")).FolderPage, "div")
const Device = later(async () => (await import("./settings.tsx")).Device, "div")
const GithubPage = later(async () => (await import("./game/github.tsx")).GithubPage, "div")
const RoomSettings = later(async () => (await import("./settings.tsx")).RoomSettings, "div")
const Workspace = later(async () => (await import("./settings.tsx")).Workspace, "div")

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
  if (project || room || (explicit && id)) return { project, room }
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
  page: string
  atlas: boolean
  backTo: string
  backLabel: string
  backShort: string
}

/** Until each God has one chat for all, a member talks to it in their room. */
const roomOf = (live: State, project?: Project) => project && live.me?.role === "member" ? live.room.find(r => !r.archived && r.gods.length === 1 && r.gods[0] === project.id) : undefined

const renderChatOrEmpty = ({ live, route, guest, project, room: here, id }: PageContext): ReactNode => {
  const room = here ?? roomOf(live, project)
  return project || room
    ? <Chat key={room?.id ?? id} project={project} room={room} focus={route.view === "chat" && route.quest ? route.quest : undefined} />
    : <main className="center">{guest ? <NoRooms /> : <Welcome archived={live.project.filter(p => p.archived).sort((a, b) => a.name.localeCompare(b.name))} />}</main>
}

const renderHomeOrAtlas = (ctx: PageContext): ReactNode =>
  ctx.page === "world" ? <main><World /></main>
    : ctx.showAtlas && ctx.project ? <AtlasHost key={ctx.project.id} project={ctx.project} load={loadAtlas} />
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
  "workspace-trophies": renderChatOrEmpty,
  "workspace-history": ({ project, route }) => <main><HistoryRoute key={project!.id} project={project!} noteTarget={route.quest || undefined} /></main>,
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
  settings: () => <main><Device /></main>,
  "settings-github": () => <main><GithubPage /></main>,
}

function App() {
  const live = useLive(), route = useRoute()
  const guest = live.me?.role === "guest", member = live.me?.role === "member"
  const waitingNew = !guest && route.at === "w" && !!route.id
    && !live.project.some(p => p.id === route.id)
    && isWaitingProject(route.id)
  const { project, room } = chosen(live, route)
  const archivedProjects = new Set(live.project.filter(p => p.archived).map(p => p.id))
  const asks = useOpenNeeds(live).length
  // An address that names a God or a room that is not there says so, instead of showing another one.
  const missing = live.seen && (route.at === "w" || route.at === "r") && !!route.id && !project && !room
  const { id, activeRoute, page, questOpen, atlas, view, showAtlas, showBoard, backTo, backLabel, backShort } = resolveView({
    route, seen: live.seen, guest, member, project, room, lastViews,
    world: live.project.filter(p => !p.archived).length > 1,
  })
  const workspaceTabs = !guest && !!project && !room && !waitingNew
  const chatShown = live.seen && workspaceTabs && (view === "chat" || (view === "board" && typeof innerWidth === "number" && innerWidth >= 1180))
  const lastGodAt = chatShown && project
    ? live.message.reduce((max, m) => (m.project === project.id && !m.room && m.from === "god" && !m.quest && m.at > max ? m.at : max), 0)
    : 0

  const historyNoteDest = live.seen && !guest && activeRoute === "workspace-history" && project && route.quest
    ? resolveNoteRoute({
        projectId: project.id,
        noteId: route.quest,
        entries: live.tavern,
        quests: live.quest,
        rooms: live.room,
      })
    : undefined
  const redirectingNoteToQuest = !!historyNoteDest && !!project && !historyNoteDest.startsWith(`w/${project.id}/history`)

  useNotify({ live, route, page, view, project, room, asks })
  useEffect(() => {
    if (!historyNoteDest) return
    const want = `#${historyNoteDest}`
    if (location.hash !== want) location.replace(want)
  }, [historyNoteDest])
  useEffect(() => {
    if (!live.seen || !isOwner(live.me)) return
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
  useEffect(() => { if (chatShown && project) markChatSeen(project.id, lastGodAt) }, [chatShown, project?.id, lastGodAt])
  useEffect(() => { document.title = asks ? `(${asks}) Ichor` : "Ichor" }, [asks])
  useEffect(() => {
    if ((route.at === "w" && project && !project.archived && route.id === id) || (route.at === "r" && room && !room.archived && route.id === id)) {
      try { localStorage.setItem("last", `${route.at}/${id}`) } catch {}
    }
  }, [route, id, project?.archived, room?.archived])
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      // Alt and a number opens the God that shows this number, Escape leaves what lies over the chat.
      if (e.altKey && /^Digit[1-9]$/.test(e.code)) {
        const p = shownProject(Number(e.code.slice(5)) - 1, live)
        if (p) { e.preventDefault(); go(`w/${p.id}`) }
      } else if (e.key === "Escape" && !e.defaultPrevented && !(e.target as Element | null)?.closest?.("input, textarea, select")) {
        const dest = escapeTarget(route, questOpen, backTo)
        if (dest !== undefined) go(dest)
      }
    }
    addEventListener("keydown", keys)
    return () => removeEventListener("keydown", keys)
  }, [live, route, questOpen, backTo])

  useEffect(() => { if (live.seen) return loadRest([Chat, Board, QuestPage, Servers, HistoryPage, Device, FolderPage]) }, [live.seen])

  if (!live.seen) return <Gate live={live} />

  const mainContent = waitingNew ? <main className="center"><div className="hello"><img src={mark} alt="" width={88} height={88} /><p role="status">Opening your new workspace…</p></div></main>
    : missing ? <main className="center"><NotFound kind={route.at === "r" ? "room" : "workspace"} onSearch={openSearch} /></main>
    : redirectingNoteToQuest ? null
    : pageRenderers[activeRoute]({ live, route, guest, project, room, id, page, showAtlas, atlas, backTo, backLabel, backShort })

  return <div className="app" data-page={page} data-view={view}>
    <Menu route={route} current={page === "chat" || page === "setup" || page === "history" ? id : undefined} />
    {mainContent}
    {showBoard && !waitingNew && <aside aria-label="Quest board"><Board project={project} room={room} view={route.view} quest={route.quest} /></aside>}
    <PhoneBar route={route} view={view} project={project} room={room} />
    <Notices live={live} />
    <Share live={live} />
    <Files />
    <SearchPanel project={project} room={room} />
    <AddWorkspace />
    <TipAnnouncer />
    <Feast />
    <ToastStack />
  </div>
}

function HistoryRoute({ project, noteTarget }: { project: Project; noteTarget?: string }) {
  const live = useLive()
  const tasks = useAllTasks()
  const jumpSeq = useJumpSeq()
  const tick = useNow()
  const guest = live.me?.role === "guest"
  const hasRunning = live.quest.some(q => q.project === project.id && q.state !== "delivered" && q.state !== "stopped")
  const now = hasRunning ? Math.floor(tick / 5_000) * 5_000 : undefined
  return <HistoryPage
    project={project}
    quests={live.quest}
    tasks={tasks}
    notes={guest ? undefined : live.tavern}
    leaders={guest ? [] : live.leader}
    me={guest ? undefined : live.me}
    noteTarget={guest ? undefined : noteTarget}
    jumpSeq={jumpSeq}
    now={now}
    picture={<Tile kind="workspace" id={project.id} size={36} />}
    onBack={() => go(`w/${project.id}`)}
    questHref={q => `#${questPath(q as Parameters<typeof questPath>[0])}`}
    guest={guest}
  />
}

createRoot(document.getElementById("app")!).render(<App />)
