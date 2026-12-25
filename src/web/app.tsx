/** The frame of the page: which workspace or room is open, and what shows when there is nothing to show yet. */
import { useEffect, useMemo, useRef, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { isOwner } from "../rights.ts"
import type { Project, Quest, Room, Task } from "../types.ts"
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
import { openSearch, SearchPanel } from "./game/search.tsx"
import { World } from "./game/world.tsx"
import { useAllTasks, useLeader, useLive, useTasks, type State } from "./live.ts"
import { useNotify, useOpenNeeds } from "./notify.tsx"
import { shownProject } from "./order.ts"
import { agentsHref, parsePlace, questHref, type ParsedPlace, type PlaceScope } from "./places.ts"
import { type RouteName } from "./routes.ts"
import { go, Icon, mark, questPath, Tile, useNow, useRoute, WorkspaceLogo, type Route } from "./ui.tsx"
import "./worker.ts"

// Remember where the person came from before opening a quest page, per workspace or room.
const lastViews = new Map<string, string>()
// Remember the previous hash when opening an agent page or God's turn so Back returns to the exact origin.
const backOrigin = new Map<string, string>()
const loadAtlas = () => import("./atlas/index.tsx")

// The map comes first. Every other page is a file of its own, fetched quietly when the first page stands.
const Chat = later(async () => (await import("./game/chat.tsx")).Chat)
const Board = later(async () => (await import("./game/board.tsx")).Board, "div")
const QuestPage = later(async () => (await import("./game/quest.tsx")).QuestPage)
const AgentPage = later(async () => (await import("./agent.tsx")).AgentPage, "div")
const HistoryPage = later(async () => (await import("./game/history.tsx")).HistoryPage, "div")
const Servers = later(async () => (await import("./game/servers.tsx")).Servers, "div")
const FolderPage = later(async () => (await import("./folder.tsx")).FolderPage, "div")
const Device = later(async () => (await import("./settings.tsx")).Device, "div")
const GithubPage = later(async () => (await import("./game/github.tsx")).GithubPage, "div")
const RoomSettings = later(async () => (await import("./settings.tsx")).RoomSettings, "div")
const Workspace = later(async () => (await import("./settings.tsx")).Workspace, "div")

function labelForBack(to: string, live: State): string {
  const clean = to.startsWith("#") ? to.slice(1) : to
  if (!clean) return "Back"
  const p = parsePlace(clean)
  if (p?.kind === "agents") return "Back to Agents"
  if (p?.kind === "changes") return "Back to Changes"
  if (p?.kind === "proof") return "Back to Proof"
  if (p?.kind === "agent") return "Back to the agent"
  if (p?.kind === "god") return "Back to the God's turn"
  const segs = clean.split("/")
  if ((segs[0] === "w" || segs[0] === "r") && segs[2] === "quest" && segs[3]) {
    const q = live.quest.find(x => x.id === segs[3])
    return q?.n !== undefined ? `Back to Quest ${q.n}` : "Back to the quest"
  }
  if (segs[2] === "board") return "Back to the quest board"
  if (segs[2] === "leaders") return "Back to Heroes"
  if (segs[2] === "trophies") return "Back to the Trophy hall"
  if (segs[2] === "tavern") return "Back to the tavern"
  if (segs[2] === "history") return "Back to History"
  if (segs[2] === "chat") return "Back to the God"
  if (segs[0] === "r") return "Back to the room"
  if (segs[0] === "w") return "Back to the map"
  return "Back"
}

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
  place?: ParsedPlace
  agentBackTo: string
  agentBackLabel: string
  godBackTo: string
  godBackLabel: string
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

const renderAgent = ({ route, place, agentBackTo, agentBackLabel }: PageContext): ReactNode => {
  const scope: PlaceScope = place?.kind === "agent" ? place.scope : { at: route.at === "r" ? "r" : "w", id: route.id }
  const questId = place?.kind === "agent" ? place.questId : route.quest
  const thread = place?.kind === "agent" ? place.thread : (route.target?.startsWith("agent/") ? route.target.slice(6) : "")
  return <QuestAgentRoute
    key={`${scope.at}:${scope.id}:${questId}:${thread}`}
    scope={scope}
    questId={questId}
    thread={thread}
    backTo={agentBackTo}
    backLabel={agentBackLabel}
  />
}

/** Every routed page is chosen strictly through a Record keyed by the names in `routes.ts`. */
const pageRenderers: Record<RouteName, (ctx: PageContext) => ReactNode> = {
  home: renderHomeOrAtlas,
  menu: renderHomeOrAtlas,
  "workspace-atlas": renderHomeOrAtlas,
  "workspace-chat": renderChatOrEmpty,
  "workspace-board": renderChatOrEmpty,
  "workspace-leaders": renderChatOrEmpty,
  "workspace-tavern": renderChatOrEmpty,
  "workspace-trophies": renderChatOrEmpty,
  "workspace-history": ({ project }) => <main><HistoryRoute key={project!.id} project={project!} /></main>,
  "workspace-quest": ({ route, project, backTo, backLabel, backShort }) =>
    <QuestPage key={route.quest} project={project} questId={route.quest} target={route.target} backTo={backTo} backLabel={backLabel} backShort={backShort} />,
  "workspace-agent": renderAgent,
  "workspace-god": ({ route, godBackTo, godBackLabel }) =>
    <GodTurnRoute
      key={`${route.id}:${route.quest}`}
      projectId={route.id}
      startedRaw={route.quest}
      backTo={godBackTo}
      backLabel={godBackLabel}
    />,
  "workspace-setup": ({ project }) => <main><Workspace key={project!.id} p={project!} /></main>,
  "room-chat": renderChatOrEmpty,
  "room-board": renderChatOrEmpty,
  "room-quest": ({ route, project, room, backTo, backLabel, backShort }) =>
    <QuestPage key={route.quest} project={project} room={room} questId={route.quest} target={route.target} backTo={backTo} backLabel={backLabel} backShort={backShort} />,
  "room-agent": renderAgent,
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
  const asks = useOpenNeeds(live).length
  const rawHash = route.raw ?? ""
  const place = !guest ? parsePlace(rawHash) : undefined
  // An address that names a God or a room that is not there says so, instead of showing another one.
  const missing = live.seen && (route.at === "w" || route.at === "r") && !!route.id && !project && !room
  const { id, activeRoute, page, questOpen, agentOpen, godOpen: godRouteOpen, atlas, view, showAtlas, showBoard, backTo, backLabel, backShort } = resolveView({
    route, seen: live.seen, guest, member, project, room, lastViews,
    world: live.project.filter(p => !p.archived).length > 1,
  })
  // Track previous route for Back navigation on agent and God-turn pages.
  const prevRawRef = useRef<string>("")
  if (live.seen && rawHash !== prevRawRef.current) {
    const fromRaw = prevRawRef.current
    prevRawRef.current = rawHash
    if ((agentOpen || godRouteOpen) && fromRaw && fromRaw !== rawHash) {
      const fromPlace = parsePlace(fromRaw)
      if (fromPlace?.kind !== "agent" && fromPlace?.kind !== "god") {
        backOrigin.set(rawHash, fromRaw)
      }
    }
  }

  const agentDefaultBack = place?.kind === "agent"
    ? agentsHref(place.scope, place.questId).slice(1)
    : backTo
  const agentBackTo = agentOpen ? (backOrigin.get(rawHash) ?? agentDefaultBack) : backTo
  const agentBackLabel = labelForBack(agentBackTo, live)

  const godProject = godRouteOpen ? live.project.find(p => p.id === route.id) : undefined
  const godDefaultBack = godProject ? `w/${godProject.id}/chat` : ""
  const godBackTo = godRouteOpen ? (backOrigin.get(rawHash) ?? godDefaultBack) : backTo
  const godBackLabel = labelForBack(godBackTo, live)

  const workspaceTabs = !guest && !!project && !room && !waitingNew
  const chatShown = live.seen && workspaceTabs && !godRouteOpen && (view === "chat" || (view === "board" && typeof innerWidth === "number" && innerWidth >= 1180))
  const lastGodAt = chatShown && project
    ? live.message.reduce((max, m) => (m.project === project.id && !m.room && m.from === "god" && !m.quest && m.at > max ? m.at : max), 0)
    : 0

  useNotify({ live, route, page, view, project, room, asks })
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
      // Alt and a number opens the God that shows this number, Escape goes one step back.
      if (e.altKey && /^Digit[1-9]$/.test(e.code)) {
        const p = shownProject(Number(e.code.slice(5)) - 1, live)
        if (p) { e.preventDefault(); go(`w/${p.id}`) }
      } else if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector("dialog[open]") && !(e.target as Element | null)?.closest?.("input, textarea, select")) {
        if (agentOpen) go(agentBackTo)
        else if (godRouteOpen) go(godBackTo)
        else if (questOpen && place && (place.kind === "agents" || place.kind === "changes" || place.kind === "proof")) {
          go(questHref(place.scope, place.questId).slice(1))
        } else {
          const dest = escapeTarget(route, questOpen, backTo)
          if (dest !== undefined) go(dest)
        }
      }
    }
    addEventListener("keydown", keys)
    return () => removeEventListener("keydown", keys)
  }, [live, route, questOpen, agentOpen, godRouteOpen, place, backTo, agentBackTo, godBackTo])

  useEffect(() => { if (live.seen) return loadRest([Chat, Board, QuestPage, Servers, HistoryPage, Device, FolderPage]) }, [live.seen])

  if (!live.seen) return <Gate live={live} />

  const mainContent = waitingNew ? <main className="center"><div className="hello"><img src={mark} alt="" width={88} height={88} /><p role="status">Opening your new workspace…</p></div></main>
    : missing ? <main className="center"><NotFound kind={route.at === "r" ? "room" : "workspace"} onSearch={openSearch} /></main>
    : pageRenderers[activeRoute]({ live, route, guest, project, room, id, page, showAtlas, atlas, backTo, backLabel, backShort, place, agentBackTo, agentBackLabel, godBackTo, godBackLabel })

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

function MissingPlace({ title, text, backTo, backLabel, project, scopeName }: {
  title: string
  text: string
  backTo: string
  backLabel: string
  project?: Project
  scopeName?: string
}) {
  return <main className="questpage" data-missing="">
    <header className="bar-top">
      <button type="button" className="quiet qp-back" aria-label={backLabel} onClick={() => go(backTo)}>
        <Icon name="back" size={16} /><span>Back</span>
      </button>
      {scopeName && <span className="qp-crumb">
        {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={20} />}
        <span>{scopeName}</span>
      </span>}
    </header>
    <div className="qp-scroll">
      <div className="nothing qp-missing">
        <img src={mark} alt="" width={56} height={56} />
        <h1>{title}</h1>
        <p>{text}</p>
        <button type="button" className="go" onClick={() => go(backTo)}>{backLabel}</button>
      </div>
    </div>
  </main>
}

function buildThreadMap(q: Quest, tasks: readonly Task[], heroName?: string): Map<string, string> {
  const m = new Map<string, string>()
  if (q.leader?.thread) m.set(q.leader.thread, heroName ? `Leader ${heroName}` : "Leader")
  if (q.short?.by?.thread) m.set(q.short.by.thread, q.round ? `Angel in round ${q.round}` : "Angel")
  if (q.judge?.thread) m.set(q.judge.thread, q.short ? "Short check" : q.round ? `Angel in round ${q.round}` : "Angel")
  for (const t of tasks) {
    if (t.run?.thread) m.set(t.run.thread, `Task ${t.n}`)
    if (t.check?.thread) m.set(t.check.thread, `Check of task ${t.n}`)
  }
  return m
}

function QuestAgentRoute({ scope, questId, thread, backTo, backLabel }: {
  scope: PlaceScope
  questId: string
  thread: string
  backTo: string
  backLabel: string
}) {
  const live = useLive()
  const tasks = useTasks(questId)
  const room: Room | undefined = scope.at === "r" ? live.room.find(r => r.id === scope.id) : undefined
  const q = live.quest.find(x => x.id === questId && (scope.at === "r" ? x.room === scope.id : x.project === scope.id))
  const hero = useLeader(q?.hero)
  const project = q ? live.project.find(p => p.id === q.project) : (scope.at === "w" ? live.project.find(p => p.id === scope.id) : undefined)
  const questThreads = useMemo(() => q ? buildThreadMap(q, tasks, hero?.name) : undefined, [q, tasks, hero?.name])

  if (!q) {
    const safeBack = scope.at === "r" ? (room ? `r/${room.id}` : "") : (project ? `w/${project.id}` : "")
    return <MissingPlace
      title="This agent is gone"
      text="The quest this agent belonged to is not here any more."
      backTo={safeBack}
      backLabel={room ? "Back to the room" : project ? "Back to the God" : "Back"}
      project={project}
      scopeName={room?.name ?? project?.name}
    />
  }

  return <main className="agentpage">
    <AgentPage
      target={{ kind: "quest", questId: q.id, thread }}
      scope={scope}
      hero={hero}
      tasks={tasks}
      questTitle={q.title}
      project={project}
      roomName={room?.name}
      questThreads={questThreads}
      onBack={() => go(backTo)}
      backLabel={backLabel}
    />
  </main>
}

function GodTurnRoute({ projectId, startedRaw, backTo, backLabel }: {
  projectId: string
  startedRaw: string
  backTo: string
  backLabel: string
}) {
  const live = useLive()
  const project = live.project.find(p => p.id === projectId)
  const validStarted = /^\d+$/.test(startedRaw) ? Number(startedRaw) : Number.NaN
  if (!project || !Number.isSafeInteger(validStarted)) {
    return <MissingPlace
      title="This turn of the God is gone"
      text={project ? "This address does not point to a turn of the God." : "This workspace is not here any more."}
      backTo={project ? `w/${project.id}` : ""}
      backLabel={project ? "Back to the God" : "Back"}
      project={project}
      scopeName={project?.name}
    />
  }
  const hallEntry = Object.entries(project.halls ?? {}).find(([, run]) => run.started === validStarted)
  const roomName = hallEntry ? live.room.find(r => r.id === hallEntry[0])?.name : undefined

  return <main className="agentpage">
    <AgentPage
      target={{ kind: "god", projectId: project.id, started: validStarted }}
      project={project}
      roomName={roomName}
      onBack={() => go(backTo)}
      backLabel={backLabel}
    />
  </main>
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
