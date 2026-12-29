import { hasInbox } from "./decisions.ts"
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { isOwner } from "../rights.ts"
import type { Project, Quest, Task } from "../types.ts"
import { addIsOpen, clearWaitingProject, isWaitingProject, openAdd, subscribeOpen } from "./add-state.ts"
import { BackgroundLive } from "./answer-view.ts"
import { chooseWorkspace, escapeTarget, resolveView, settingsPage, showsChat } from "./workspace-view.ts"
import { settingsReturn } from "./settings/origin.ts"
import { markChatSeen } from "./chat-seen.ts"
import { CiteGoneBanner, CiteLayer, registerCiteHandler, type CiteTarget } from "./cite.tsx"
import { Feast } from "./effects.tsx"
import { Files } from "./file-host.tsx"
import { Gate, NoGod, NotFound, Notices, Share, Welcome } from "./game/gate.tsx"
import { Button, TipAnnouncer, ToastStack } from "./game/kit.tsx"
import { later, loadRest, quiet } from "./game/later.tsx"
import { Menu, PhoneBar, useLiveInboxCount } from "./game/menu.tsx"
import { useRouteMotion } from "./game/route-motion.ts"
import { RejectQuestHost } from "./game/reject-quest.tsx"
import { RetryPreviewLazyHost } from "./game/retry-preview-host.tsx"
import { SearchHost } from "./game/search-host.tsx"
import { openSearch, useJumpSeq } from "./game/search-state.ts"
import { useWideWorkspace, WorkspacePane } from "./game/workspace-pane.tsx"
import { liveSnapshot, useAllTasks, useLeader, useLiveSlice, useLiveStore, useProject, useTasks, type State } from "./live.ts"
import { scheduleMediaPrefetch } from "./media-chunks.ts"
import { liveNeeds, useNotify } from "./notify.tsx"
import { shownProject } from "./order.ts"
import { Pictures } from "./picture-host.tsx"
import { agentsHref, parsePlace, questHref, type ParsedPlace, type PlaceScope } from "./places.ts"
import { canSee, oldLink, parseRoute, resolveNoteRoute, type RouteName } from "./routes.ts"
import { go, Icon, mark, questPath, Tile, useNow, useRoute, WorkspaceLogo, type Route } from "./ui.tsx"
import { godAt } from "./device.ts"
import { IchorRouter, where } from "./where.ts"
import "./worker.ts"
import pixelFont from "./design/pixelify-sans.woff2" with { type: "file" }

if (typeof FontFace !== "undefined") {
  document.fonts.add(new FontFace("Pixelify Sans", `url("${pixelFont}")`, { weight: "600", display: "swap" }))
}

const lastViews = new Map<string, string>()
const questOrigin = new Map<string, { account?: string; from: string }>()
let agentsOrigin: { account?: string; from: string } | undefined
const backOrigin = new Map<string, { account?: string; from: string }>()

const AddWorkspace = later(async () => (await import("./add.tsx")).AddWorkspace, "div")

function AddWorkspaceHost() {
  const open = useSyncExternalStore(subscribeOpen, addIsOpen, addIsOpen)
  const [opened, setOpened] = useState(open)
  useEffect(() => { if (open) setOpened(true) }, [open])
  return open || opened ? <AddWorkspace /> : null
}

const chatPage = later(async () => (await import("./game/chat.tsx")).Chat)
const boardPage = later(async () => (await import("./game/board.tsx")).Board, "div")
const Chat = memo(chatPage)
const Board = memo(boardPage)
const QuestPage = later(async () => (await import("./game/quest.tsx")).QuestPage)
const AgentPage = later(async () => (await import("./agent.tsx")).AgentPage, "div")
const HistoryPage = later(async () => (await import("./game/history.tsx")).HistoryPage, "div")
const Servers = later(async () => (await import("./game/servers.tsx")).Servers, "div")
const InboxPage = later(async () => (await import("./game/inbox.tsx")).Inbox, "div")
const AgentsOverview = later(() => import("./game/agents-overview.tsx").then(m => m.AgentsOverview), "div")
if (typeof window !== "undefined" && parseRoute(where()).name === "agents-overview") {
  void AgentsOverview.load().catch(() => {})
}
const QuotaPage = later(async () => (await import("./game/quota.tsx")).Quota, "div")
const SkillsPage = later(async () => (await import("./skills.tsx")).SkillsPage, "div")
const FolderPage = later(async () => (await import("./folder.tsx")).FolderPage, "div")
const SchedulesPage = later(async () => (await import("./schedules.tsx")).SchedulesPage, "div")
const SettingsPage = later(async () => (await import("./settings/index.tsx")).Settings, "div")
const EffectsPage = later(async () => (await import("./game/effects-page.tsx")).EffectsPage, "div")
const World = later(async () => (await import("./game/world.tsx")).World, "div")

function labelForBack(to: string, quests: readonly Quest[]): string {
  const clean = to.startsWith("#") ? to.slice(1) : to
  if (!clean) return "Back to All Gods"
  if (clean === "menu") return "Back to the menu"
  if (clean === "inbox" || clean.startsWith("inbox/")) return "Back to Inbox"
  if (clean === "menu/agents") return "Back to Agents"
  if (clean === "servers") return "Back to Servers"
  if (clean === "quota") return "Back to Quota"
  if (clean === "settings" || clean.startsWith("settings/")) return "Back to Settings"
  if (clean === "skills") return "Back to Skills"
  if (clean === "schedules") return "Back to Schedules"
  if (clean === "folder" || clean.startsWith("folder/")) return "Back to God's folder"
  const p = parsePlace(clean)
  if (p?.kind === "agents") return "Back to Agents"
  if (p?.kind === "changes") return "Back to Changes"
  if (p?.kind === "proof") return "Back to Proof"
  if (p?.kind === "agent") return "Back to the agent"
  if (p?.kind === "god") return "Back to the God's turn"
  const segs = clean.split("/")
  if (segs[0] === "w" && segs[2] === "quest" && segs[3]) {
    const q = quests.find(x => x.id === segs[3])
    return q?.n !== undefined ? `Back to Quest ${q.n}` : "Back to the quest"
  }
  if (segs[2] === "board") return "Back to the quest board"
  if (segs[2] === "leaders") return "Back to Heroes"
  if (segs[2] === "trophies") return "Back to the Trophy hall"
  if (segs[2] === "history" || segs[2] === "tavern") return "Back to History"
  if (segs[0] === "w" && segs[2] === "setup") return "Back to Settings"
  if (segs[0] === "w") return "Back to the God"
  return "Back"
}

function questBackFromOrigin(
  saved: { account?: string; from: string } | undefined,
  opts: { account?: string; guest: boolean; member: boolean; scopedInbox: boolean; world: boolean },
): { backTo: string; backLabel: string; backShort: string } | undefined {
  if (!saved || saved.account !== opts.account) return undefined
  const origin = parseRoute(saved.from)
  if (!origin.matched || !canSee(origin.name, opts.guest, opts.member, opts.scopedInbox)) return undefined
  if (origin.at === "inbox") {
    return { backTo: saved.from, backLabel: "Back to Inbox", backShort: "Inbox" }
  }
  if (origin.name === "agents-overview") {
    return { backTo: "menu/agents", backLabel: "Back to Agents", backShort: "Agents" }
  }
  if (origin.at === "home" && opts.world && !opts.guest) {
    return { backTo: "", backLabel: "Back to All Gods", backShort: "Gods" }
  }
  return undefined
}

function routeBackFromOrigin(
  saved: { account?: string; from: string } | undefined,
  opts: { account?: string; guest: boolean; member: boolean; scopedInbox: boolean; projects: readonly Project[]; skipName?: RouteName },
): string | undefined {
  if (!saved || saved.account !== opts.account) return undefined
  const origin = parseRoute(saved.from)
  if (!origin.matched || (opts.skipName && origin.name === opts.skipName)) return undefined
  if (!canSee(origin.name, opts.guest, opts.member, opts.scopedInbox)) return undefined
  if (origin.at === "w" && !opts.projects.some(p => p.id === origin.id)) return undefined
  return origin.at === "home" ? "" : saved.from
}

function agentsBackFromOrigin(
  saved: { account?: string; from: string } | undefined,
  opts: { account?: string; guest: boolean; member: boolean; scopedInbox: boolean; projects: readonly Project[] },
): string | undefined {
  return routeBackFromOrigin(saved, { ...opts, skipName: "agents-overview" })
}

const ContextMenu = quiet(async () => (await import("./game/context-menu.tsx")).ContextMenu)

const WaitingVoice = quiet(async () => (await import("./dictation.tsx")).WaitingVoiceBanner)

function lastWorkspace() {
  try { return localStorage.getItem("last") ?? "" } catch { return "" }
}

type PageContext = {
  projects: readonly Project[]
  route: Route
  guest: boolean
  owner: boolean
  project?: Project
  id?: string
  view: string
  page: string
  backTo: string
  backLabel: string
  backShort: string
  place?: ParsedPlace
  agentBackTo: string
  agentBackLabel: string
  agentsBackTo: string
  agentsBackLabel: string
  godBackTo: string
  godBackLabel: string
  historyBackTo: string
  historyBackLabel: string
}

const renderChatOrEmpty = ({ projects, route, guest, project, view }: PageContext): ReactNode =>
  project
    ? <WorkspacePane key={project.id} visible={view !== "board"}>
        <Chat project={project} focus={route.view === "chat" && route.quest ? route.quest : undefined} />
      </WorkspacePane>
    : <main className="center">{guest ? <NoGod /> : <Welcome archived={projects.filter(p => p.archived).sort((a, b) => a.name.localeCompare(b.name))} />}</main>

function MenuOverview() {
  const wide = useMemo(() => matchMedia("(min-width: 760px)"), [])
  const [shown, setShown] = useState(wide.matches)
  useEffect(() => {
    const sync = () => setShown(wide.matches)
    wide.addEventListener("change", sync)
    sync()
    return () => wide.removeEventListener("change", sync)
  }, [wide])
  return shown ? <main className="center"><World autoRedirectSingle={false} /></main> : null
}

const renderAgent = ({ route, place, agentBackTo, agentBackLabel }: PageContext): ReactNode => {
  const scope: PlaceScope = place?.kind === "agent" ? place.scope : { at: "w", id: route.id }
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

const pageRenderers: Record<RouteName, (ctx: PageContext) => ReactNode> = {
  home: ctx => ctx.page === "world" ? <main><World /></main> : renderChatOrEmpty(ctx),
  menu: ctx => ctx.project ? <MenuOverview /> : renderChatOrEmpty(ctx),
  "agents-overview": ctx => ctx.owner
    ? <main><AgentsOverview onBack={() => go(ctx.agentsBackTo)} backLabel={ctx.agentsBackLabel} /></main>
    : renderChatOrEmpty(ctx),
  "workspace-home": renderChatOrEmpty,
  "workspace-chat": renderChatOrEmpty,
  "workspace-board": renderChatOrEmpty,
  "workspace-todo": renderChatOrEmpty,
  "workspace-leaders": renderChatOrEmpty,
  "workspace-trophies": renderChatOrEmpty,
  "workspace-history": ({ project, route, historyBackTo, historyBackLabel }) => <main><HistoryRoute key={project!.id} project={project!} noteTarget={route.quest || undefined} backTo={historyBackTo} backLabel={historyBackLabel} /></main>,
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
  "workspace-setup": ({ route, project }) => <main><SettingsPage place="god" p={project!} tab={route.quest} target={route.target} /></main>,
  servers: () => <main><Servers /></main>,
  inbox: ({ route }) => <main><InboxPage focus={route.id} /></main>,
  "inbox-entry": ({ route }) => <main><InboxPage focus={route.id} /></main>,
  quota: () => <main><QuotaPage /></main>,
  skills: () => <main><SkillsPage /></main>,
  folder: ({ route }) => <main><FolderPage key={route.id} path={route.id} /></main>,
  "folder-file": ({ route }) => <main><FolderPage key={route.id} path={route.id} /></main>,
  schedules: () => <main><SchedulesPage /></main>,
  settings: ({ route }) => <main><SettingsPage place="ichor" tab={route.id} target={route.target} /></main>,
  "settings-effects": () => <main><EffectsPage /></main>,
}

function GateHost() {
  return <Gate live={useLiveStore(s => s.snap)} />
}

function NoticesHost() {
  const slice = useLiveSlice(s => ({ state: s.state, outage: s.outage, store: s.store, update: s.update, note: s.note, wrong: s.wrong }))
  return <Notices live={slice as State} />
}

function ShareHost() {
  const slice = useLiveSlice(s => ({ seen: s.seen, me: s.me, state: s.state, project: s.project }))
  return <Share live={slice as State} />
}

function ChatSeenTracker({ projectId, active }: { projectId?: string; active: boolean }) {
  const lastGodAt = useLiveStore(s =>
    active && projectId
      ? s.message.reduce((max, m) => (m.project === projectId && m.from === "god" && !m.quest && !m.questChat && !m.todos?.length && m.at > max ? m.at : max), 0)
      : 0,
  )
  useEffect(() => {
    if (!active || !projectId) return
    const markVisible = () => { if (!document.hidden) markChatSeen(projectId, lastGodAt) }
    markVisible()
    document.addEventListener("visibilitychange", markVisible)
    return () => document.removeEventListener("visibilitychange", markVisible)
  }, [active, projectId, lastGodAt])
  return null
}

function NotifyHost({ route, page, view, project, chatShown = false }: { chatShown?: boolean; route: Route; page: string; view: string; project?: Project }) {
  const slice = useLiveSlice(s => ({
    seen: s.seen, state: s.state, hellos: s.hellos, me: s.me,
    quest: s.quest, task: s.task, message: s.message, project: s.project, user: s.user, settings: s.settings,
  }))
  const asks = useMemo(() => liveNeeds(slice).length, [slice.me?.id, slice.me?.role, slice.quest, slice.task, slice.message, slice.project, slice.user, slice.settings])
  useNotify({ live: slice as State, route, page, view, project, asks, chatShown })
  useEffect(() => { document.title = asks ? `(${asks}) Ichor` : "Ichor" }, [asks])
  return null
}

function PhoneBarHost({ route, view, project, inboxActive, onOpenInbox, agentsActive, onOpenAgents }: {
  route: Route; view: string; project?: Project; inboxActive: boolean; onOpenInbox?: () => void; agentsActive?: boolean; onOpenAgents?: () => void
}) {
  const asks = useLiveInboxCount()
  return <PhoneBar route={route} view={view} project={project} onOpenInbox={onOpenInbox} inboxCount={asks} inboxActive={inboxActive} onOpenAgents={onOpenAgents} agentsActive={agentsActive} />
}

function App() {
  const { seen, me, projects, speech } = useLiveSlice(s => ({
    seen: s.seen, me: s.me, projects: s.project, speech: s.speech,
  }))
  const route = useRoute()
  const deferredRoute = useDeferredValue(route)
  const changedWorkspace = route.at !== deferredRoute.at || route.id !== deferredRoute.id
  const viewRoute = changedWorkspace || route.view === "quest" ? route : deferredRoute
  const [switching, startSwitch] = useTransition()
  const guest = me?.role === "guest", member = me?.role === "member", owner = isOwner(me)
  const waitingNew = !guest && route.at === "w" && !!route.id
    && !projects.some(p => p.id === route.id)
    && isWaitingProject(route.id)
  const project = chooseWorkspace(projects, guest, route, route.at === "w" ? "" : lastWorkspace())
  const rawHash = route.raw ?? ""
  const place = !guest ? parsePlace(rawHash) : undefined
  const missing = seen && route.at === "w" && !!route.id && !project && !guest
  const scopedInbox = hasInbox(me, projects)
  const world = projects.filter(p => !p.archived).length > 1
  const { id, activeRoute, gone, page, questOpen, agentOpen, godOpen: godRouteOpen, view, showBoard, backTo, backLabel, backShort } = resolveView({
    route: viewRoute, seen, guest, member, scopedInbox, project, lastViews,
    world, moving: !!oldLink(viewRoute.raw ?? "", projects),
  })
  const prevRawRef = useRef<string | undefined>(undefined)
  const questKey = questOpen && route.id && route.quest ? `${route.id}:${route.quest}` : ""
  const historyRouteOpen = seen && activeRoute === "workspace-history"
  if (seen) {
    if (prevRawRef.current === undefined) {
      prevRawRef.current = rawHash
    } else if (rawHash !== prevRawRef.current) {
      const fromRaw = prevRawRef.current
      prevRawRef.current = rawHash
      if ((agentOpen || godRouteOpen) && fromRaw && fromRaw !== rawHash) {
        const fromPlace = parsePlace(fromRaw)
        if (fromPlace?.kind !== "agent" && fromPlace?.kind !== "god") {
          backOrigin.set(rawHash, { account: me?.id, from: fromRaw })
        }
      }
      if (route.name === "workspace-history" && canSee("workspace-history", guest, member, scopedInbox) && route.id && fromRaw !== rawHash) {
        const fromRoute = parseRoute(fromRaw)
        const sameProjectHistory = fromRoute.name === "workspace-history" && fromRoute.id === route.id
        const fromQuest = fromRoute.at === "w" && fromRoute.view === "quest"
        if (!sameProjectHistory && !fromQuest) {
          backOrigin.set(`history:${route.id}`, { account: me?.id, from: fromRaw })
        }
      }
      if (route.name === "agents-overview" && canSee("agents-overview", guest, member, scopedInbox)) {
        const fromRoute = parseRoute(fromRaw)
        const fromQuestKey = fromRoute.at === "w" && fromRoute.id && fromRoute.view === "quest" && fromRoute.quest
          ? `${fromRoute.id}:${fromRoute.quest}`
          : ""
        const returningFromAgentsQuest = fromQuestKey
          && questOrigin.get(fromQuestKey)?.account === me?.id
          && questOrigin.get(fromQuestKey)?.from === "menu/agents"
        if (!returningFromAgentsQuest && fromRoute.name !== "agents-overview") {
          agentsOrigin = { account: me?.id, from: fromRaw }
        }
      }
      if (questKey) {
        const fromRoute = parseRoute(fromRaw)
        const sameQuest = fromRoute.at === "w" && fromRoute.id === route.id && fromRoute.view === "quest" && fromRoute.quest === route.quest
        if (!sameQuest) {
          if (fromRoute.at === "inbox" || fromRoute.name === "agents-overview" || (fromRoute.at === "home" && world && !guest)) {
            questOrigin.set(questKey, { account: me?.id, from: fromRaw })
          } else {
            questOrigin.delete(questKey)
          }
        }
      }
    }
  }

  const questOriginBack = questKey
    ? questBackFromOrigin(questOrigin.get(questKey), { account: me?.id, guest, member, scopedInbox, world })
    : undefined
  const effectiveBackTo = questOriginBack?.backTo ?? backTo
  const effectiveBackLabel = questOriginBack?.backLabel ?? backLabel
  const effectiveBackShort = questOriginBack?.backShort ?? backShort

  const originOpts = { account: me?.id, guest, member, scopedInbox, projects }
  const agentsRouteOpen = seen && activeRoute === "agents-overview"
  if (agentsOrigin && agentsOrigin.account !== me?.id) agentsOrigin = undefined
  const agentsBackTo = agentsRouteOpen
    ? (agentsBackFromOrigin(agentsOrigin, originOpts) ?? "")
    : ""
  const agentsBackLabel = useLiveStore(s => agentsRouteOpen ? labelForBack(agentsBackTo, s.quest) : "Back to All Gods")

  const agentDefaultBack = place?.kind === "agent"
    ? agentsHref(place.scope, place.questId).slice(1)
    : backTo
  const agentBackTo = agentOpen ? (routeBackFromOrigin(backOrigin.get(rawHash), originOpts) ?? agentDefaultBack) : backTo
  const agentBackLabel = useLiveStore(s => agentOpen ? labelForBack(agentBackTo, s.quest) : "Back")

  const godProject = godRouteOpen ? projects.find(p => p.id === route.id) : undefined
  const godDefaultBack = godProject ? `w/${godProject.id}/chat` : ""
  const godBackTo = godRouteOpen ? (routeBackFromOrigin(backOrigin.get(rawHash), originOpts) ?? godDefaultBack) : backTo
  const godBackLabel = useLiveStore(s => godRouteOpen ? labelForBack(godBackTo, s.quest) : "Back")

  const historyDefaultBack = project ? `w/${project.id}/chat` : ""
  const historyBackTo = historyRouteOpen && project
    ? (routeBackFromOrigin(backOrigin.get(`history:${project.id}`), { ...originOpts, skipName: "workspace-history" }) ?? historyDefaultBack)
    : historyDefaultBack
  const historyBackLabel = useLiveStore(s => historyRouteOpen ? labelForBack(historyBackTo, s.quest) : "Back to the God")

  const workspaceTabs = !guest && !!project && !waitingNew
  const wide = useWideWorkspace()
  const chatShown = seen && workspaceTabs && showsChat(view, godRouteOpen, wide)

  const historyNoteFrom = viewRoute.raw ?? ""
  const historyNoteDest = useLiveStore(s => {
    if (!seen || guest || viewRoute !== route || activeRoute !== "workspace-history" || !project || !viewRoute.quest) return undefined
    const to = resolveNoteRoute({
      projectId: project.id,
      noteId: viewRoute.quest,
      entries: s.tavern,
      quests: s.quest,
    })
    const here = `w/${project.id}/history/${encodeURIComponent(viewRoute.quest)}`
    const hereRaw = `w/${project.id}/history/${viewRoute.quest}`
    if (to === historyNoteFrom || (historyNoteFrom === hereRaw && to === here)) return undefined
    return to
  })
  const redirectingNoteToQuest = !!historyNoteDest && !!project && !historyNoteDest.startsWith(`w/${project.id}/history`)

  const appRef = useRef<HTMLDivElement>(null)
  useRouteMotion({
    rootRef: appRef,
    seen,
    pending: switching || route !== viewRoute,
    redirecting: redirectingNoteToQuest,
    waitingNew,
    missing: missing || gone,
    route: viewRoute,
    activeRoute,
    page,
    view,
    project,
    wide,
  })
  useEffect(() => {
    if (!seen || route.at !== "home" || !project || where()) return
    const query = new URLSearchParams(location.search)
    if (query.has("share") || query.has("share_err")) go(godAt(project.id), true)
  }, [seen, route, project])
  useEffect(() => {
    const to = seen ? oldLink(where(), projects) : undefined
    if (to) go(to, true)
  }, [seen, projects, route])
  useEffect(() => {
    if (!historyNoteDest) return
    if (where() !== historyNoteFrom) return
    go(historyNoteDest, true)
  }, [historyNoteFrom, historyNoteDest])
  useEffect(() => {
    if (!seen || !owner) return
    if (route.at === "settings" && route.id === "add") {
      go("settings", true)
      openAdd()
    }
  }, [seen, owner, route.at, route.id])
  useEffect(() => {
    if (route.at === "w" && route.id && projects.some(p => p.id === route.id)) {
      clearWaitingProject(route.id)
    }
  }, [route.at, route.id, projects])
  useEffect(() => {
    if (route.at === "w" && project && !project.archived && route.id === id) {
      try { localStorage.setItem("last", `${route.at}/${id}`) } catch {}
    }
  }, [route, id, project?.archived])
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (e.altKey && /^Digit[1-9]$/.test(e.code)) {
        const p = shownProject(Number(e.code.slice(5)) - 1, liveSnapshot())
        if (p) { e.preventDefault(); go(godAt(p.id)) }
      } else if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector("dialog[open]") && !(e.target as Element | null)?.closest?.("input, textarea, select")) {
        if (!waitingNew && (missing || gone)) {
          const dest = escapeTarget(route, false, "", true)
          if (dest !== undefined) go(dest)
        } else if (agentOpen) go(agentBackTo)
        else if (godRouteOpen) go(godBackTo)
        else if (agentsRouteOpen) go(agentsBackTo)
        else if (historyRouteOpen) go(historyBackTo)
        else if (questOpen && place && (place.kind === "agents" || place.kind === "changes" || place.kind === "proof")) {
          go(questHref(place.scope, place.questId).slice(1))
        } else if (questOpen && route.id && route.quest && (route.target === "chat" || route.target?.startsWith("chat/"))) {
          go(questHref({ at: "w", id: route.id }, route.quest).slice(1))
        } else {
          const full = settingsPage(route), start = full && settingsReturn(full)
          const dest = start ?? escapeTarget(route, questOpen, effectiveBackTo)
          if (dest !== undefined) go(dest)
        }
      }
    }
    addEventListener("keydown", keys)
    return () => removeEventListener("keydown", keys)
  }, [route, waitingNew, missing, gone, questOpen, agentOpen, godRouteOpen, agentsRouteOpen, historyRouteOpen, place, effectiveBackTo, agentBackTo, godBackTo, agentsBackTo, historyBackTo])

  useEffect(() => {
    if (seen) return loadRest([chatPage, boardPage, QuestPage, InboxPage,
      ...(owner ? [AgentsOverview] : []), Servers, HistoryPage, SettingsPage, FolderPage, SchedulesPage])
  }, [seen, owner])
  useEffect(() => { if (seen) scheduleMediaPrefetch() }, [seen])

  if (!seen) return <><GateHost /><NotifyHost route={route} page={page} view={view} /></>

  const mainContent = waitingNew ? <main className="center"><div className="hello"><img src={mark} alt="" width={88} height={88} /><p role="status">Opening your new workspace…</p></div></main>
    : missing ? <main className="center"><NotFound kind="workspace" onSearch={openSearch} /></main>
    : gone ? <main className="center"><NotFound onSearch={openSearch} /></main>
    : redirectingNoteToQuest ? null
    : pageRenderers[activeRoute]({ projects, route: viewRoute, guest, owner, project, id, page, view, backTo: effectiveBackTo, backLabel: effectiveBackLabel, backShort: effectiveBackShort, place, agentBackTo, agentBackLabel, agentsBackTo, agentsBackLabel, godBackTo, godBackLabel, historyBackTo, historyBackLabel })

  return <>
  <NoticesHost />
  <div ref={appRef} key={me?.id} className="app" data-page={page} data-view={view} data-pending={switching || route !== viewRoute || undefined}>
    <Menu route={route} current={activeRoute === "menu" ? undefined : page === "chat" || page === "setup" || page === "history" ? id : undefined} />
    {mainContent}
    {showBoard && !waitingNew && <aside aria-label="Quest board">
      <WorkspacePane key={project?.id} visible={view === "board"}>
        <Board project={project} view={viewRoute.view === "chat" ? "board" : viewRoute.view} quest={viewRoute.quest} />
      </WorkspacePane>
    </aside>}
    <PhoneBarHost route={route} view={view} project={project}
      onOpenInbox={hasInbox(me, projects) ? () => startSwitch(() => go("inbox")) : undefined} inboxActive={page === "inbox"}
      onOpenAgents={owner ? () => startSwitch(() => go("menu/agents")) : undefined} agentsActive={page === "agents-overview"} />
    <ChatSeenTracker projectId={project?.id} active={chatShown} />
    <BackgroundLive value={true}>
      <NotifyHost route={viewRoute} page={page} view={view} project={project} chatShown={chatShown} />
      <Pictures />
      {speech && <WaitingVoice route={route} project={project} view={view} />}
      <ShareHost />
      <Files />
      <SearchHost project={project} />
      {owner && <RejectQuestHost />}
      <RetryPreviewLazyHost />
      <ContextMenu project={project?.id} />
      <AddWorkspaceHost />
      <TipAnnouncer />
      <CiteLayer />
      <Feast />
      <ToastStack />
    </BackgroundLive>
  </div>
  </>
}

function MissingPlace({ title, text, backTo, backLabel, project, scopeName, citeMatch }: {
  title: string
  text: string
  backTo: string
  backLabel: string
  project?: Project
  scopeName?: string
  citeMatch?: (cite: CiteTarget) => boolean
}) {
  const [goneCite, setGoneCite] = useState<CiteTarget | undefined>()
  const citeMatchRef = useRef(citeMatch)
  citeMatchRef.current = citeMatch

  useEffect(() => {
    if (!citeMatchRef.current) return
    return registerCiteHandler(req => {
      if (!citeMatchRef.current?.(req.cite)) return false
      setGoneCite(req.cite)
      req.resolve("reached")
      return true
    })
  }, [Boolean(citeMatch)])

  return <main className="questpage" data-missing="">
    <header className="bar-top">
      <Button feelKind={false} type="button" className="quiet qp-back" aria-label={backLabel} onClick={() => go(backTo)}>
        <Icon name="back" size={16} /><span>Back</span>
      </Button>
      {scopeName && <span className="qp-crumb">
        {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={20} />}
        <span>{scopeName}</span>
      </span>}
    </header>
    <div className="qp-scroll">
      <div className="nothing qp-missing">
        {goneCite && <CiteGoneBanner cite={goneCite} onClose={() => setGoneCite(undefined)} />}
        <img src={mark} alt="" width={56} height={56} />
        <h1>{title}</h1>
        <p>{text}</p>
        <Button kind="main" type="button" className="go" onClick={() => go(backTo)}>{backLabel}</Button>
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
  const tasks = useTasks(questId)
  const q = useLiveStore(s => s.quest.find(x => x.id === questId && x.project === scope.id))
  const hero = useLeader(q?.hero)
  const project = useProject(q ? q.project : scope.id)
  const questThreads = useMemo(() => q ? buildThreadMap(q, tasks, hero?.name) : undefined, [q, tasks, hero?.name])

  if (!q) {
    const safeBack = project ? `w/${project.id}` : ""
    return <MissingPlace
      title="This agent is gone"
      text="The quest this agent belonged to is not here any more."
      backTo={safeBack}
      backLabel={project ? "Back to the God" : "Back"}
      project={project}
      scopeName={project?.name}
      citeMatch={c => c.quest === questId && c.agent === thread}
    />
  }

  return <main className="agentpage">
    <AgentPage
      target={{ kind: "quest", questId: q.id, thread }}
      scope={scope}
      hero={hero}
      tasks={tasks}
      questN={q.n}
      questTitle={q.title}
      project={project}
      citeDisabled={Boolean(project?.archived)}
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
  const project = useProject(projectId)
  const validStarted = /^\d+$/.test(startedRaw) ? Number(startedRaw) : Number.NaN
  if (!project || !Number.isSafeInteger(validStarted)) {
    return <MissingPlace
      title="This turn of the God is gone"
      text={project ? "This address does not point to a turn of the God." : "This workspace is not here any more."}
      backTo={project ? `w/${project.id}` : ""}
      backLabel={project ? "Back to the God" : "Back"}
      project={project}
      scopeName={project?.name}
      citeMatch={c => c.turn !== undefined && (!c.project || c.project === projectId)}
    />
  }

  return <main className="agentpage">
    <AgentPage
      target={{ kind: "god", projectId: project.id, started: validStarted }}
      project={project}
      citeDisabled={Boolean(project.archived)}
      onBack={() => go(backTo)}
      backLabel={backLabel}
    />
  </main>
}

function HistoryRoute({ project, noteTarget, backTo, backLabel }: { project: Project; noteTarget?: string; backTo: string; backLabel: string }) {
  const { quests, notes, leaders, users, me } = useLiveSlice(s => ({
    quests: s.quest,
    notes: s.tavern,
    leaders: s.leader,
    users: s.user,
    me: s.me,
  }))
  const tasks = useAllTasks()
  const jumpSeq = useJumpSeq()
  const tick = useNow()
  const guest = me?.role === "guest"
  const hasRunning = quests.some(q => q.project === project.id && q.state !== "delivered" && q.state !== "stopped")
  const now = hasRunning ? Math.floor(tick / 5_000) * 5_000 : undefined
  return <HistoryPage
    project={project}
    quests={quests}
    tasks={tasks}
    notes={guest ? undefined : notes}
    leaders={guest ? [] : leaders}
    users={users}
    me={guest ? undefined : me}
    noteTarget={guest ? undefined : noteTarget}
    jumpSeq={jumpSeq}
    now={now}
    picture={<Tile kind="workspace" id={project.id} size={36} />}
    onBack={() => go(backTo)}
    backLabel={backLabel}
    questHref={q => `#${questPath(q as Parameters<typeof questPath>[0])}`}
    guest={guest}
  />
}

createRoot(document.getElementById("app")!).render(
  <IchorRouter>
    <App />
  </IchorRouter>,
)
