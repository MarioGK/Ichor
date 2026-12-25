/** The frame of the page: which workspace or room is open, and what shows when there is nothing to show yet. */
import { useEffect, useMemo, useRef } from "react"
import { createRoot } from "react-dom/client"
import type { Project, Quest, Room, Task } from "../types.ts"
import { AgentPage } from "./agent.tsx"
import { AtlasHost } from "./atlas/host.tsx"
import { escapeTarget, resolveView } from "./atlas/route.ts"
import { markChatSeen } from "./atlas/seen.ts"
import { Board } from "./board.tsx"
import { Chat } from "./chat.tsx"
import { Feast } from "./effects.tsx"
import { FolderPage } from "./folder.tsx"
import { HistoryPage } from "./history.tsx"
import { clearNotice, clearWrong, order, useAllTasks, useLeader, useLive, useTasks, type State } from "./live.ts"
import { useNotify } from "./notify.tsx"
import { agentsHref, parsePlace, questHref, type PlaceScope } from "./places.ts"
import { questPath } from "./quest.tsx"
import { QuestPage } from "./questpage.tsx"
import { Rail } from "./rail.tsx"
import { SearchPanel } from "./search.tsx"
import { Servers } from "./servers.tsx"
import { Device, RoomSettings, Workspace } from "./settings.tsx"
import { Share } from "./share.tsx"
import { go, Icon, mark, needs, short, Tile, useNow, useRoute, WorkspaceLogo, type Route } from "./ui.tsx"
import "./worker.ts"

// Remember where the person came from before opening a quest page, per workspace or room.
const lastViews = new Map<string, string>()
// Remember the previous hash when opening an agent page or God's turn so Back returns to the exact origin.
const backOrigin = new Map<string, string>()
const loadAtlas = () => import("./atlas/index.tsx")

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
  if (segs[2] === "leaders") return "Back to Leaders"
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
  if (project || room) return { project, room }
  const first = guest ? undefined : live.project.filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name))[0]
  return { project: first, room: first ? undefined : live.room.filter(r => !r.archived).sort((a, b) => a.name.localeCompare(b.name))[0] }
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
  const rawHash = route.raw ?? ""
  const place = !guest ? parsePlace(rawHash) : undefined
  const godRouteOpen = live.seen && !guest && route.at === "w" && route.view === "god"
  const agentOpen = live.seen && !guest && place?.kind === "agent"

  const resolved = resolveView({
    route, seen: live.seen, guest, project, room, lastViews,
  })
  const { id, page, atlas, showAtlas, backTo, backLabel, backShort } = resolved
  const questOpen = resolved.questOpen && !agentOpen
  const view = agentOpen ? "quest" : godRouteOpen ? "chat" : resolved.view
  const showBoard = resolved.showBoard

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

  const workspaceTabs = !guest && !!project && !room
  const chatShown = live.seen && workspaceTabs && !godRouteOpen && (view === "chat" || (view === "board" && typeof innerWidth === "number" && innerWidth >= 1180))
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
      // Alt and a number opens a workspace, Escape goes one step back.
      if (e.altKey && /^Digit[1-9]$/.test(e.code)) {
        const p = live.project.filter(x => !x.archived).sort((a, b) => a.name.localeCompare(b.name))[Number(e.code.slice(5)) - 1]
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
  }, [live.project, route, questOpen, agentOpen, godRouteOpen, place, backTo, agentBackTo, godBackTo])

  if (!live.seen) return <Gate live={live} />

  return <div className="app" data-page={page} data-view={view}>
    <Rail route={route} current={page === "chat" || page === "setup" || page === "history" ? id : undefined} />
    {page === "servers" ? <main><Servers /></main>
      : page === "folder" && !guest ? <main><FolderPage key={route.id} path={route.id} /></main>
      : page === "settings" ? <main><Device section={route.id} /></main>
      : page === "setup" ? <main>{room ? <RoomSettings room={room} /> : project && !guest ? <Workspace key={project.id} p={project} /> : null}</main>
      : page === "history" && project && !guest ? <main><HistoryRoute key={project.id} project={project} /></main>
      : agentOpen && place?.kind === "agent" ? <QuestAgentRoute
          key={`${place.scope.at}:${place.scope.id}:${place.questId}:${place.thread}`}
          scope={place.scope}
          questId={place.questId}
          thread={place.thread}
          backTo={agentBackTo}
          backLabel={agentBackLabel}
        />
      : godRouteOpen ? <GodTurnRoute
          key={`${route.id}:${route.quest}`}
          projectId={route.id}
          startedRaw={route.quest}
          backTo={godBackTo}
          backLabel={godBackLabel}
        />
      : questOpen ? <QuestPage key={route.quest} project={project} room={room} questId={route.quest} target={route.target} backTo={backTo} backLabel={backLabel} backShort={backShort} />
      : showAtlas && project ? <AtlasHost key={project.id} project={project} load={loadAtlas} />
      : atlas ? null
      : project || room ? <Chat key={id} project={project} room={room} focus={route.view === "chat" && route.quest ? route.quest : undefined} /> : <main className="center">{guest ? <NoRooms /> : <Welcome archived={live.project.filter(p => p.archived).sort((a, b) => a.name.localeCompare(b.name))} />}</main>}
    {showBoard && <aside aria-label="Quest board"><Board project={project} room={room} view={guest && route.view === "quest" ? "board" : route.view} quest={guest && route.view === "quest" ? "" : route.quest} /></aside>}
    {workspaceTabs && !godRouteOpen && (view === "chat" || view === "board") && <a className="button quiet to-map" href={`#w/${project.id}`}><Icon name="back" size={16} />Map</a>}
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
  if (q.short?.by?.thread) m.set(q.short.by.thread, q.round ? `Judge in round ${q.round}` : "Judge")
  if (q.judge?.thread) m.set(q.judge.thread, q.short ? "Short check" : q.round ? `Judge in round ${q.round}` : "Judge")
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
