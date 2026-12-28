import { hasInbox, inboxNeeds } from "../decisions.ts"
/**
 * Menu at the side (desktop & phone #menu) and truthful bottom bar on the phone.
 * Drop-in replacement for src/web/rail.tsx and app.tsx's phone tabbar.
 *
 * Round 2 discipline:
 * - Entries stay calmly on the dark ground (no gold plates on rows).
 * - Gold is ONLY the small waiting count badge.
 * - Footer: Servers, Quota, Settings.
 * - The owner has Inbox in the fourth phone slot. Model rules are in Settings.
 *   Servers, Quota, Settings, and Search live in the menu without duplicating the bottom bar.
 */
import { useCallback, useEffect, useMemo, useState, useTransition } from "react"
import { godAt } from "../device.ts"
import { menuPlainSnippet } from "./menu-snippet.ts"
import { spaceLine } from "../../status.ts"
import type { Project, Task } from "../../types.ts"
import { isMultiRepo } from "../../repos.ts"
import { isOwner } from "../../rights.ts"
import { openAdd } from "../add-state.ts"
import dark from "../brand/wordmark.svg"
import { agentsLabel, formatCountLine, liveCounts, needsLabel } from "../counts.ts"
import { feel } from "../effects/feel.ts"
import { useAllTasks, useLiveSlice, type State } from "../live.ts"
import { projectSummary, useRailOrder } from "../order.ts"
import { scheduleStatus } from "../schedule-status.ts"
import { go, Icon, short, WorkspaceLogo, type Route } from "../ui.tsx"
import { Tag } from "./kit.tsx"
import { multiRepoCountLabel, repoSummaryTip } from "./repo-ui.ts"
import { SearchTrigger } from "./search-trigger.tsx"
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

const latestMessage = (live: State, match: (m: State["message"][number]) => boolean) =>
  live.message.reduce<State["message"][number] | undefined>((a, m) => (match(m) && (!a || m.at > a.at) ? m : a), undefined)

export const snippet = (m: State["message"][number], live: Pick<State, "quest" | "project">) => menuPlainSnippet(m.text, {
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

type MenuLiveState = Pick<State, "me" | "state" | "project" | "quest" | "message" | "user" | "leader" | "routine" | "settings" | "server" | "schedule" | "skillsWaiting" | "home" | "version">
type BarLiveState = Pick<State, "me" | "project" | "quest" | "message" | "user" | "leader" | "routine" | "settings">

export function Menu(props: MenuProps) {
  if (props.live && props.tasks) return <MenuView {...props} live={props.live} tasks={props.tasks} />
  if (props.live) return <MenuWithTasks {...props} live={props.live} />
  return <MenuConnected {...props} />
}

function MenuWithTasks(props: MenuProps & { live: State }) {
  return <MenuView {...props} live={props.live} tasks={useAllTasks()} />
}

function MenuConnected(props: MenuProps) {
  const live = useLiveSlice(s => ({
    me: s.me, state: s.state, project: s.project, quest: s.quest, message: s.message,
    user: s.user, leader: s.leader, routine: s.routine, settings: s.settings,
    server: s.server, schedule: s.schedule, skillsWaiting: s.skillsWaiting, home: s.home,
    version: s.version,
  }))
  const tasksStore = useAllTasks()
  return <MenuView {...props} live={live} tasks={props.tasks ?? tasksStore} />
}

function MenuView({
  route,
  current,
  live,
  tasks,
  now: propNow,
  onGo,
}: Omit<MenuProps, "live" | "tasks"> & { live: MenuLiveState; tasks: Task[] }) {
  const now = useHalfMinute(propNow)
  const [, startTransition] = useTransition()
  const rawNav = onGo ?? go
  const nav = useCallback((to: string) => startTransition(() => rawNav(to)), [rawNav, startTransition])
  const guest = live.me?.role === "guest", owner = isOwner(live.me)

  const { projects: orderedProjects, listProps } = useRailOrder(live as State, route)

  const allCounts = liveCounts(live as State, tasks, now)
  const totalAsks = allCounts.all.needsYou
  const inboxCount = inboxNeeds(live.me, live.project, allCounts.all.needs).length
  const totalRunning = allCounts.all.running
  const hasMoney = allCounts.hasMoney
  const activeAgents = allCounts.all.agentsCount
  const worldSummary = formatCountLine(allCounts.all)

  const awayServers = live.server.filter(s => s.on && s.load && !s.load.online && !s.rented).length
  const awakeServers = live.server.filter(s => s.on && s.load?.online).length
  const scheduleMark = useMemo(() => {
    if (!owner) return undefined
    const statuses = (["memory", "learn", "threads"] as const).map(id =>
      scheduleStatus(id, live.schedule.find(s => s.id === id), live.routine, live.project),
    )
    if (statuses.some(s => s.failed)) return { tone: "bad", text: "Failed" }
    if (statuses.some(s => s.retryAt !== undefined)) return { tone: "quiet", text: "Waiting" }
    if (statuses.some(s => s.workspaceWait)) return { tone: "you", text: "Waiting" }
    return undefined
  }, [owner, live.schedule, live.routine, live.project])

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
      {hasInbox(live.me, live.project) && <button type="button" className="mn-foot-btn mn-inbox" data-nav="inbox" aria-current={route.at === "inbox" ? "page" : undefined}
        onClick={() => { feel("switch"); nav("inbox") }}>
        <Icon name="inbox" size={18} /><span>Inbox</span>
        {inboxCount > 0 && <span className="mn-badge mn-foot-badge" data-tone="you" aria-label={needsLabel(inboxCount)}>{inboxCount}</span>}
      </button>}
      {owner && <button type="button" className="mn-foot-btn mn-agents" data-nav="menu/agents" aria-label="Agents" aria-current={route.name === "agents-overview" ? "page" : undefined}
        onClick={() => { feel("switch"); nav("menu/agents") }}>
        <Icon name="cpu" size={18} /><span>Agents</span>
      </button>}

      <div className="mn-scroll" {...listProps}>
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
            <Icon name="home" size={18} />
            <span className="mn-world-body">
              <span>All Gods</span>
              <span className="mn-world-sub">
                {worldSummary || `${orderedProjects.length} Gods ready`}
              </span>
            </span>
            {!owner && totalAsks > 0 ? (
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
              <span className="gk-num" style={{ fontSize: "var(--size-1)", color: "var(--dim)" }}>{orderedProjects.length}</span>
            </div>
            <ul className="mn-list" data-list="gods">
              {orderedProjects.map((p, i) => {
                const s = projectSummary(p, live as State)
                const pc = allCounts.forProject(p.id)
                const sl = spaceLine({
                  quests: s.quests,
                  tasks,
                  counts: pc,
                  live: !!p.live,
                  reading: s.reading,
                  lastWroteAt: s.lastWroteAt,
                  now,
                  guest,
                  archived: !!p.archived,
                })
                const fallback = s.lastMessage
                  ? `${s.lastMessage.from === "god" ? "God" : "You"}: ${snippet(s.lastMessage, live) || (s.lastMessage.cites?.length ? "Cited a passage" : "Attached a file")}`
                  : "No messages yet"
                const askLine = !!sl?.ask
                const ask = pc.needsYou
                const runningQuests = pc.running
                const waitingQuests = pc.waiting
                const countSub = formatCountLine(pc)
                const second = !askLine && runningQuests > 1 && waitingQuests > 0
                  ? countSub
                  : (sl?.text ?? fallback)
                const extraCounts = ask > 0 && countSub !== second
                  ? countSub
                  : !askLine && runningQuests === 1 && waitingQuests > 0
                    ? `${waitingQuests} waiting`
                    : ""
                const repoLabel = owner && isMultiRepo(p) ? multiRepoCountLabel(p) : ""
                const repoTip = owner && isMultiRepo(p) ? repoSummaryTip(p) : undefined
                const countsLine = [extraCounts, repoLabel].filter(Boolean).join(" · ")
                const isSelected = current === p.id
                const lastAt = s.lastAt || undefined
                const shortcut = i < 9 ? i + 1 : undefined
                return (
                  <li key={p.id}>
                    <button
                      type="button"
                      className="mn-row"
                      data-god={p.id}
                      title={repoTip}
                      aria-current={isSelected ? "page" : undefined}
                      aria-keyshortcuts={shortcut !== undefined ? `Alt+${shortcut}` : undefined}
                      onClick={() => {
                        feel("switch")
                        nav(godAt(p.id))
                      }}
                    >
                      <WorkspaceLogo projectId={p.id} logoId={p.logo?.show?.id} size={36} surface={isSelected ? "raise" : "ground"} />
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
                            <span className="mn-badge" data-tone="you" aria-label={needsLabel(ask)}>{ask}</span>
                          ) : runningQuests > 0 ? (
                            <span className="mn-badge" data-tone="run" aria-label={`${runningQuests} running`}>{runningQuests}</span>
                          ) : s.reading ? (
                            <span className="mn-dot" role="img" aria-label="God is reading" title="God is reading" />
                          ) : null}
                        </span>
                        {countsLine && <span className="mn-row-counts">{countsLine}</span>}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
            {owner && <button
              type="button"
              className="mn-add"
              onClick={() => {
                feel("open")
                openAdd()
              }}
            >
              <Icon name="plus" size={14} />
              <span>Add a workspace</span>
            </button>}
          </>
        )}
      </div>

      {/* FOOTER: Servers -> Quota -> Settings */}
      <footer className="mn-foot">
        {!guest && (
          <button
            type="button"
            className="mn-foot-btn" data-nav="servers"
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
              data-tone={awayServers > 0 ? "bad" : hasMoney ? "you" : activeAgents > 0 ? "run" : undefined}
            >
              {awayServers > 0
                ? `${awayServers} away${activeAgents > 0 ? ` · ${agentsLabel(activeAgents)}` : ""}`
                : hasMoney
                  ? "Needs you"
                  : activeAgents > 0
                    ? (awakeServers > 0 ? `${awakeServers} up · ${agentsLabel(activeAgents)}` : agentsLabel(activeAgents))
                    : awakeServers > 0
                      ? `${awakeServers} awake`
                      : ""}
            </span>
          </button>
        )}

        {owner && (
          <button
            type="button"
            className="mn-foot-btn" data-nav="skills"
            aria-current={route.at === "skills" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("skills")
            }}
          >
            <Icon name="repo" size={17} />
            <span>Skills</span>
            {(live.skillsWaiting ?? 0) > 0 && (
              <span className="mn-badge mn-foot-badge" data-tone="you" aria-label={`${live.skillsWaiting} waiting`}>
                {live.skillsWaiting}
              </span>
            )}
          </button>
        )}

        {owner && (
          <button
            type="button"
            className="mn-foot-btn" data-nav={route.at === "w" ? `folder/local/${route.id}` : "folder/local"}
            aria-current={route.at === "folder" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav(route.at === "w" ? `folder/local/${route.id}` : "folder/local")
            }}
          >
            <Icon name="store" size={17} />
            <span>God’s folder</span>
            <span className="mn-foot-meta" data-tone={live.home?.state === "offline" ? "bad" : undefined}>
              {live.home?.pending ? `${live.home.pending} waiting` : live.home?.state === "offline" ? "Offline" : ""}
            </span>
          </button>
        )}

        {owner && (
          <button
            type="button"
            className="mn-foot-btn" data-nav="schedules"
            aria-current={route.at === "schedules" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("schedules")
            }}
          >
            <Icon name="schedule" size={17} />
            <span>Schedules</span>
            {scheduleMark && (
              <span className="mn-foot-meta" data-tone={scheduleMark.tone} data-mark="">
                {scheduleMark.text}
              </span>
            )}
          </button>
        )}

        {!guest && (
          <button
            type="button"
            className="mn-foot-btn" data-nav="quota"
            aria-current={route.at === "quota" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("quota")
            }}
          >
            <Icon name="cost" size={17} />
            <span>Quota</span>
          </button>
        )}

        <button
          type="button"
          className="mn-foot-btn" data-nav="settings"
          aria-current={route.at === "settings" ? "page" : undefined}
          onClick={() => {
            feel("switch")
            nav("settings")
          }}
        >
          <Icon name="gear" size={17} />
          <span>Settings</span>
        </button>

        {live.version && (
          <div className="mn-version" title={live.version} aria-label={`Version ${live.version.slice(0, 7)}`}>
            v{live.version.slice(0, 7)}
          </div>
        )}
      </footer>

    </nav>
  )
}

export const Rail = Menu

// ==========================================================================
// 2. PHONE BOTTOM BAR — Gods, God, Quests and Inbox
// ==========================================================================

export type PhoneBarProps = {
  route: Route
  view: string
  project?: Project
  live?: State
  tasks?: Task[]
  /** The global owner and project Owners have an Inbox. */
  onOpenInbox?: () => void
  inboxCount?: number
  inboxActive?: boolean
  /** Only the global owner has the Agents dashboard. */
  onOpenAgents?: () => void
  agentsActive?: boolean
  onGo?: (to: string) => void
}

export function PhoneBar(props: PhoneBarProps) {
  if (props.live && props.tasks) return <PhoneBarView {...props} live={props.live} tasks={props.tasks} />
  if (props.live) return <PhoneBarWithTasks {...props} live={props.live} />
  return <PhoneBarConnected {...props} />
}

function PhoneBarWithTasks(props: PhoneBarProps & { live: State }) {
  return <PhoneBarView {...props} live={props.live} tasks={useAllTasks()} />
}

function PhoneBarConnected(props: PhoneBarProps) {
  const live = useLiveSlice(s => ({
    me: s.me, project: s.project, quest: s.quest, message: s.message,
    user: s.user, leader: s.leader, routine: s.routine, settings: s.settings,
  }))
  const tasksStore = useAllTasks()
  return <PhoneBarView {...props} live={live} tasks={props.tasks ?? tasksStore} />
}

function PhoneBarView({
  view,
  project,
  live,
  tasks,
  onOpenInbox,
  inboxCount = 0,
  inboxActive,
  onOpenAgents,
  agentsActive,
  onGo,
}: Omit<PhoneBarProps, "live" | "tasks"> & { live: BarLiveState; tasks: Task[] }) {
  const [, startTransition] = useTransition()
  const rawNav = onGo ?? go
  const nav = useCallback((to: string) => startTransition(() => rawNav(to)), [rawNav, startTransition])
  const guest = live.me?.role === "guest", owner = isOwner(live.me)
  const showAgents = owner && !!onOpenAgents

  const id = project?.id
  const allCounts = liveCounts(live as State, tasks)
  const inBox = onOpenInbox ? new Set(inboxNeeds(live.me, live.project, allCounts.all.needs)) : undefined
  const needs = guest ? [] : allCounts.all.needs.filter(n => !inBox?.has(n))
  const hereAsks = id ? needs.filter(n => n.project === id).length : 0
  const hereRunning = id ? allCounts.forProject(id).running : 0

  const inSpace = !!id && (view === "chat" || view === "board" || view === "quest")
  const worldBadge = inSpace ? needs.length - hereAsks : needs.length

  const godReading =
    [project?.god, project?.memberGod].some(run => run && !run.ended)

  const base = `w/${encodeURIComponent(id ?? "")}`
  const cols = 3 + (onOpenInbox ? 1 : 0) + (showAgents ? 1 : 0)

  return (
    <footer className="tabbar mn-phonebar" data-cols={cols} aria-label="Navigation">
      <button
        type="button"
        className="mn-ptab" data-nav="menu"
        aria-current={view === "menu" || (view === "page" && !inboxActive && !agentsActive) ? "page" : undefined}
        onClick={() => { feel("switch"); nav("menu") }}
      >
        <Icon name="home" size={18} />
        <span className="mn-ptab-label">Gods</span>
        {worldBadge > 0 && (
          <span
            className="mn-ptab-badge"
            data-tone="you"
            aria-label={needsLabel(worldBadge)}
          >
            {worldBadge}
          </span>
        )}
      </button>

      <button
        type="button"
        className="mn-ptab" data-nav={`${base}/chat`}
        aria-current={view === "chat" && !!id ? "page" : undefined}
        disabled={!id}
        onClick={() => { feel("switch"); nav(`${base}/chat`) }}
      >
        <Icon name="chat" size={18} />
        <span className="mn-ptab-label">God</span>
        {godReading && <span className="mn-ptab-dot" aria-label="God is reading" />}
      </button>

      <button
        type="button"
        className="mn-ptab" data-nav={`${base}/board`}
        aria-current={view === "board" || view === "quest" ? "page" : undefined}
        disabled={!id}
        onClick={() => { feel("switch"); nav(`${base}/board`) }}
      >
        <Icon name="quests" size={18} />
        <span className="mn-ptab-label">Quests</span>
        {hereAsks > 0 ? (
          <span className="mn-ptab-badge" data-tone="you" aria-label={needsLabel(hereAsks)}>{hereAsks}</span>
        ) : hereRunning > 0 ? (
          <span className="mn-ptab-dot" aria-label={`${hereRunning} running`} />
        ) : null}
      </button>

      {onOpenInbox && (
        <button
          type="button"
          className="mn-ptab" data-nav="inbox"
          aria-current={inboxActive ? "page" : undefined}
          onClick={() => { feel("switch"); startTransition(() => onOpenInbox()) }}
        >
          <Icon name="inbox" size={18} />
          <span className="mn-ptab-label">Inbox</span>
          {inboxCount > 0 && (
            <span className="mn-ptab-badge" data-tone="you" aria-label={needsLabel(inboxCount)}>{inboxCount}</span>
          )}
        </button>
      )}

      {owner && onOpenAgents && (
        <button
          type="button"
          className="mn-ptab" data-nav="menu/agents"
          aria-label="Agents"
          aria-current={agentsActive ? "page" : undefined}
          onClick={() => { feel("switch"); startTransition(() => onOpenAgents()) }}
        >
          <Icon name="cpu" size={18} />
          <span className="mn-ptab-label">Agents</span>
        </button>
      )}
    </footer>
  )
}
