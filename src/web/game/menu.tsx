/**
 * Menu at the side (desktop & phone #menu) and truthful bottom bar on the phone.
 * Drop-in replacement for src/web/rail.tsx and app.tsx's phone tabbar.
 *
 * Round 2 discipline:
 * - Entries stay calmly on the dark ground (no gold plates on rows).
 * - Gold is ONLY the small waiting count badge.
 * - Footer: Servers, Quota, Settings.
 * - The fifth phone slot goes to Inbox when wired, otherwise Teach for the owner.
 *   Servers, Quota, Settings, and Search live in the menu without duplicating the bottom bar.
 */
import { useEffect, useMemo, useState } from "react"
import { godAt } from "../device.ts"
import { plain } from "../../blocks.ts"
import { spaceLine } from "../../status.ts"
import type { Project, Task } from "../../types.ts"
import { isOwner } from "../../rights.ts"
import { openAdd } from "../add.tsx"
import dark from "../brand/wordmark.svg"
import { agentsLabel, formatCountLine, liveCounts, needsLabel } from "../counts.ts"
import { feel } from "../effects/feel.ts"
import { useAllTasks, useLive, type State } from "../live.ts"
import { projectSummary, useRailOrder } from "../order.ts"
import { go, short, WorkspaceLogo, type Route } from "../ui.tsx"
import { useArtTone } from "./gate.tsx"
import { Button, SigilFrame, Tag } from "./kit.tsx"
import { SearchTrigger } from "./search.tsx"
import { ArtIcon, godSigilNumber } from "./world.tsx"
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

export const snippet = (m: State["message"][number], live: Pick<State, "quest" | "project">) => plain(m.text, {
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

function GodPicture({ p, active, surface }: { p: Project; active: boolean; surface: "ground" | "raise" }) {
  if (p.logo?.show?.id) {
    return <WorkspaceLogo projectId={p.id} logoId={p.logo.show.id} size={36} surface={surface} />
  }
  return <SigilFrame sigil={godSigilNumber(p.id)} kind="workspace" tone={active ? "run" : "calm"} size={36} active={active} />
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

export function Menu({
  route,
  current,
  live: propLive,
  tasks: propTasks,
  now: propNow,
  onGo,
}: MenuProps) {
  const liveStore = useLive()
  const tasksStore = useAllTasks()
  const live = propLive ?? liveStore
  const tasks = propTasks ?? tasksStore
  const now = useHalfMinute(propNow)
  const tone = useArtTone()
  const nav = onGo ?? go
  const guest = live.me?.role === "guest", owner = isOwner(live.me)

  const { projects: orderedProjects, listProps } = useRailOrder(live, route)

  const allCounts = liveCounts(live, tasks, now)
  const totalAsks = allCounts.all.needsYou
  const totalRunning = allCounts.all.running
  const hasMoney = allCounts.hasMoney
  const activeAgents = allCounts.all.agentsCount
  const worldSummary = formatCountLine(allCounts.all)

  const awayServers = live.server.filter(s => s.on && s.load && !s.load.online && !s.rented).length
  const awakeServers = live.server.filter(s => s.on && s.load?.online).length
  const archivedProjects = useMemo(() => new Set(live.project.filter(p => p.archived).map(p => p.id)), [live.project])
  const scheduleMark = useMemo(() => {
    if (!owner) return undefined
    const failed = live.schedule.some(s => s.said?.startsWith("Failed"))
      || (["tidy", "improve", "threads"] as const).some(kind => {
        const latest = live.routine
          .filter(r => r.kind === kind && r.state !== "running" && (!r.project || !archivedProjects.has(r.project)))
          .sort((a, b) => b.at - a.at)[0]
        return latest?.state === "failed"
      })
    if (failed) return { tone: "bad" as const, text: "Failed" }
    const waiting = live.schedule.some(s =>
      Object.entries(s.places ?? {}).some(([pid, pl]) => !!pl.waits && !archivedProjects.has(pid)),
    )
    if (waiting) return { tone: "you" as const, text: "Waiting" }
    return undefined
  }, [owner, live.schedule, live.routine, archivedProjects])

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

      <div className="mn-scroll" {...listProps}>
        {/* World map button — calm on ground, gold ONLY on waiting count */}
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
            <ArtIcon name="map" size={18} tone={tone} />
            <span className="mn-world-body">
              <span>All Gods</span>
              <span className="mn-world-sub">
                {worldSummary || `${orderedProjects.length} Gods ready`}
              </span>
            </span>
            {totalAsks > 0 ? (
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
                const s = projectSummary(p, live)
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
                const isSelected = current === p.id
                const isRunning = runningQuests > 0 || s.reading
                const lastAt = s.lastAt || undefined
                const shortcut = i < 9 ? i + 1 : undefined
                return (
                  <li key={p.id}>
                    <button
                      type="button"
                      className="mn-row"
                      data-god={p.id}
                      aria-current={isSelected ? "page" : undefined}
                      aria-keyshortcuts={shortcut !== undefined ? `Alt+${shortcut}` : undefined}
                      onClick={() => {
                        feel("switch")
                        nav(godAt(p.id))
                      }}
                    >
                      <GodPicture p={p} active={isRunning} surface={isSelected ? "raise" : "ground"} />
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
                        {extraCounts && <span className="mn-row-counts">{extraCounts}</span>}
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
              <ArtIcon name="plus" size={14} tone={tone} />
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
            className="mn-foot-btn"
            aria-current={route.at === "servers" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("servers")
            }}
          >
            <ArtIcon name="server" size={17} tone={tone} />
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
            className="mn-foot-btn"
            aria-current={route.at === "skills" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("skills")
            }}
          >
            <ArtIcon name="repo" size={17} tone={tone} />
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
            className="mn-foot-btn"
            aria-current={route.at === "folder" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("folder")
            }}
          >
            <ArtIcon name="store" size={17} tone={tone} />
            <span>God’s folder</span>
            <span className="mn-foot-meta" data-tone={live.home?.state === "offline" ? "bad" : undefined}>
              {live.home?.pending ? `${live.home.pending} waiting` : live.home?.state === "offline" ? "Offline" : ""}
            </span>
          </button>
        )}

        {owner && (
          <button
            type="button"
            className="mn-foot-btn"
            aria-current={route.at === "schedules" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("schedules")
            }}
          >
            <ArtIcon name="schedule" size={17} tone={tone} />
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
            className="mn-foot-btn"
            aria-current={route.at === "quota" ? "page" : undefined}
            onClick={() => {
              feel("switch")
              nav("quota")
            }}
          >
            <ArtIcon name="cost" size={17} tone={tone} />
            <span>Quota</span>
          </button>
        )}

        {owner && (
          <Button className="mn-teach" feelKind="switch" icon={<ArtIcon name="tune" size={17} tone={tone} />}
            aria-current={route.at === "settings" && route.id === "teach" ? "page" : undefined}
            onClick={() => nav("settings/teach")}>Teach models</Button>
        )}
        <button
          type="button"
          className="mn-foot-btn"
          aria-current={route.at === "settings" && route.id !== "teach" ? "page" : undefined}
          onClick={() => {
            feel("switch")
            nav("settings")
          }}
        >
          <ArtIcon name="gear" size={17} tone={tone} />
          <span>Settings</span>
        </button>
      </footer>

    </nav>
  )
}

export const Rail = Menu

// ==========================================================================
// 2. PHONE BOTTOM BAR — Gods, God, Quests (+ Inbox when Quest 17 adds it)
// ==========================================================================

export type PhoneBarProps = {
  route: Route
  view: string
  project?: Project
  live?: State
  tasks?: Task[]
  /** Plugged in by Quest 17 when the Inbox page lands; omitted until then so there are 3 tabs (max 4). */
  onOpenInbox?: () => void
  inboxCount?: number
  inboxActive?: boolean
  onGo?: (to: string) => void
}

export function PhoneBar({
  route,
  view,
  project,
  live: propLive,
  tasks: propTasks,
  onOpenInbox,
  inboxCount = 0,
  inboxActive,
  onGo,
}: PhoneBarProps) {
  const liveStore = useLive()
  const tasksStore = useAllTasks()
  const live = propLive ?? liveStore
  const tasks = propTasks ?? tasksStore
  const tone = useArtTone()
  const nav = onGo ?? go
  const guest = live.me?.role === "guest"

  const id = project?.id
  const allCounts = liveCounts(live, tasks)
  const totalAsks = allCounts.all.needsYou
  const hereScope = project ? allCounts.forProject(project.id) : undefined
  const hereAsks = guest ? 0 : (hereScope?.needsYou ?? 0)
  const hereRunning = hereScope?.running ?? 0

  // A single workspace opens its Atlas directly on the home route.
  const inSpace = view === "atlas" || (route.at === "w" && (view === "chat" || view === "board" || view === "quest"))
  const elsewhereAsks = Math.max(0, totalAsks - hereAsks)
  const worldBadge = inSpace ? elsewhereAsks : totalAsks

  const godReading =
    [project?.god, project?.memberGod].some(run => run && !run.ended)

  const base = `w/${id}`
  const showTeach = isOwner(live.me) && !onOpenInbox
  const teaching = showTeach && route.at === "settings" && route.id === "teach"
  const cols = onOpenInbox || showTeach ? 5 : 4

  return (
    <footer className="tabbar mn-phonebar" data-cols={cols} aria-label="Navigation">
      <button
        type="button"
        className="mn-ptab"
        aria-current={view === "menu" || (view === "page" && !teaching) ? "page" : undefined}
        onClick={() => { feel("switch"); nav("menu") }}
      >
        <ArtIcon name="citadel" size={18} tone={tone} />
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
        className="mn-ptab"
        aria-current={view === "atlas" ? "page" : undefined}
        disabled={!id}
        onClick={() => { feel("switch"); nav(base) }}
      >
        <ArtIcon name="map" size={18} tone={tone} />
        <span className="mn-ptab-label">Map</span>
      </button>

      <button
        type="button"
        className="mn-ptab"
        aria-current={view === "chat" && !!id ? "page" : undefined}
        disabled={!id}
        onClick={() => { feel("switch"); nav(`${base}/chat`) }}
      >
        <ArtIcon name="chat" size={18} tone={tone} />
        <span className="mn-ptab-label">God</span>
        {godReading && <span className="mn-ptab-dot" aria-label="God is reading" />}
      </button>

      <button
        type="button"
        className="mn-ptab"
        aria-current={view === "board" || view === "quest" ? "page" : undefined}
        disabled={!id}
        onClick={() => { feel("switch"); nav(`${base}/board`) }}
      >
        <ArtIcon name="quests" size={18} tone={tone} />
        <span className="mn-ptab-label">Quests</span>
        {hereAsks > 0 ? (
          <span className="mn-ptab-badge" data-tone="you" aria-label={needsLabel(hereAsks)}>{hereAsks}</span>
        ) : hereRunning > 0 ? (
          <span className="mn-ptab-dot" aria-label={`${hereRunning} running`} />
        ) : null}
      </button>

      {showTeach && (
        <button type="button" className="mn-ptab" aria-label="Teach models" aria-current={teaching ? "page" : undefined}
          onClick={() => { feel("switch"); nav("settings/teach") }}>
          <ArtIcon name="tune" size={18} tone={tone} />
          <span className="mn-ptab-label">Teach</span>
        </button>
      )}
      {onOpenInbox && (
        <button
          type="button"
          className="mn-ptab"
          aria-current={inboxActive ? "page" : undefined}
          onClick={() => { feel("switch"); onOpenInbox() }}
        >
          <ArtIcon name="inbox" size={18} tone={tone} />
          <span className="mn-ptab-label">Inbox</span>
          {inboxCount > 0 && (
            <span className="mn-ptab-badge" data-tone="you">{inboxCount}</span>
          )}
        </button>
      )}
    </footer>
  )
}
