import { reviewed } from "../../quest-confirmation.ts"
/**
 * The Blood Atlas: start page of a God (kit.tsx head, needs strip, world map with cities and Citadel,
 * city pages, desktop priorities / phone bottom sheet, clean unseen God reply, shared Composer).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { isOwner } from "../../rights.ts"
import { proposePlaces } from "../../city-places.ts"
import type { Status, StatusAction } from "../../status.ts"
import type { Project, Quest, Task } from "../../types.ts"
import { activeAnswer, subscribeAnswer } from "../answer-session.ts"
import { Composer, Outbox } from "../composer.tsx"
import { formatCountLine, liveCounts } from "../counts.ts"
import { prefs, subscribePrefs } from "../effects/prefs.ts"
import { Button, Glyph, Tag, useClock, useSlowClock } from "../game/kit.tsx"
import type { Doing } from "../game/types.ts"
import { isSameDay, projectGodGlance } from "../game/world.tsx"
import { change, order, useAllTasks, useLiveSlice, type State } from "../live.ts"
import { useOutbox, useSendingId } from "../outbox.ts"
import { go, questPath, Tile, useRoute, type Route } from "../ui.tsx"
import css from "./atlas.css" with { type: "text" }
import { cathedralReviews } from "./cathedral-model.ts"
import { citadelRoute } from "./citadel-route.ts"
import { remember, worldModel, type City, type SlotMemory } from "./cities.ts"
import { activateCity, questSheet } from "./city-activation.ts"
import { cityCards } from "./city-model.ts"
import { CityView } from "./city-view.tsx"
import { angelCopy, atlasModel, shortEtaSeen, type AtlasPlaceDetail, type AtlasState } from "./model.ts"
import { GrowthPanel, useGrowth } from "./growth.tsx"
import { MapPriorities } from "./map-priorities.tsx"
import { messageProgress } from "./message-progress.ts"
import { MessageProgressList } from "./message-progress.tsx"
import { QuestProgress } from "./quest-progress.tsx"
import { needsEntries, NeedsStrip } from "./needs.tsx"
import { chatSeenAt, latestUnseenReply, oneLineReply } from "./seen.ts"
import {
  AtlasSheetView,
  buildCitadelHere,
  type CitadelOverview,
  type LiveTodayItem,
  type NextLiveItem,
  type ServerSummaryItem,
  type SheetData,
  type WishStatusKind,
} from "./sheet.tsx"
import { WorldMap } from "./world-map.tsx"

const EMPTY_NAMES: string[] = []
const WIDE_QUERY = "(min-width: 1180px)"

export { activateCity, cityDestination, questSheet } from "./city-activation.ts"

/** A missing city is still a city page with a way back. */
export function atlasStage(
  route: Route,
  projectId: string,
  cities: readonly City[],
  historyCities?: readonly City[],
) {
  if (route.name !== "workspace-atlas" || route.id !== projectId || route.view !== "city") return { kind: "world", city: undefined } as const
  const city = cities.find(c => c.key === route.cityKey) ?? historyCities?.find(c => c.key === route.cityKey)
  return { kind: "city", city } as const
}

export function dismissAtlasSheet(event: KeyboardEvent, open: boolean, close: () => void) {
  if (!open || event.key !== "Escape" || event.defaultPrevented) return
  event.preventDefault()
  close()
}

/** In-memory fallback for slot memory when localStorage is absent or throws. */
const slotMemoryFallback = new Map<string, SlotMemory>()

// Keep attempts across atlas remounts, but let a new socket hello retry missing places.
const sentPlaces = new Set<string>()
let placesHello = 0

const slotMemoryKey = (projectId: string) => `atlas-cities:${projectId}`

function isPlainSlotValue(value: unknown, depth = 0): boolean {
  if (typeof value === "number") return Number.isFinite(value)
  if (depth > 0 && typeof value === "string") return true
  if (!value || typeof value !== "object" || Array.isArray(value) || depth >= 3) return false
  for (const v of Object.values(value as Record<string, unknown>)) {
    if (!isPlainSlotValue(v, depth + 1)) return false
  }
  return true
}

function isValidSlotMemory(value: unknown): value is SlotMemory {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!k) return false
    if (typeof v === "number") {
      if (!Number.isFinite(v)) return false
    } else if (!v || typeof v !== "object" || Array.isArray(v) || !isPlainSlotValue(v, 1)) {
      return false
    }
  }
  return true
}

function readSlotMemory(projectId: string): SlotMemory | undefined {
  try {
    if (typeof localStorage === "undefined") return slotMemoryFallback.get(projectId)
    const raw = localStorage.getItem(slotMemoryKey(projectId))
    if (!raw) return undefined
    const parsed: unknown = JSON.parse(raw)
    return isValidSlotMemory(parsed) ? parsed : undefined
  } catch {
    return slotMemoryFallback.get(projectId)
  }
}

function writeSlotMemory(projectId: string, memory: SlotMemory): void {
  slotMemoryFallback.set(projectId, memory)
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(slotMemoryKey(projectId), JSON.stringify(memory))
    }
  } catch {}
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false
    return true
  }
  const ka = Object.keys(a as Record<string, unknown>)
  const kb = Object.keys(b as Record<string, unknown>)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    if (!sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false
  }
  return true
}

type Selection =
  | { kind: "quest"; questId: string }
  | { kind: "wish"; messageId: string; text: string }
  | { kind: "citadel" }
  | { kind: "needs" }
  | { kind: "question"; key: string }
  | null

function useIsWide(): boolean {
  const [wide, setWide] = useState(() =>
    typeof window !== "undefined" && typeof matchMedia === "function" ? matchMedia(WIDE_QUERY).matches : false,
  )
  useEffect(() => {
    if (typeof matchMedia !== "function") return
    const mq = matchMedia(WIDE_QUERY)
    const onChange = () => setWide(mq.matches)
    onChange()
    mq.addEventListener?.("change", onChange)
    return () => mq.removeEventListener?.("change", onChange)
  }, [])
  return wide
}

function usePageHidden(): boolean {
  const [hidden, setHidden] = useState(() => (typeof document !== "undefined" ? document.hidden : false))
  useEffect(() => {
    if (typeof document === "undefined") return
    const onVis = () => setHidden(document.hidden)
    document.addEventListener("visibilitychange", onVis)
    return () => document.removeEventListener("visibilitychange", onVis)
  }, [])
  return hidden
}

/** Pure Blood Atlas overview & head numbers for a God, driven strictly by src/web/counts.ts. */
export function buildAtlasOverview(
  project: Project,
  live: Pick<State, "me" | "project" | "quest" | "message" | "user" | "leader" | "routine" | "server" | "settings">,
  tasks: readonly Task[],
  clockNow: number,
  modelById: Record<string, AtlasPlaceDetail> = {},
  city?: City,
): { citadelOverview: CitadelOverview; runningCount: number; waiting: number; today: number; agentsCount: number; needsCount: number } {
  const scope = liveCounts({ ...live, task: tasks }, tasks, clockNow).forProject(project.id)
  const glance = projectGodGlance(project, live as State, tasks, clockNow)
  const cityIds = city && new Set(city.quests)
  const questById = new Map<string, Quest>()
  for (const q of live.quest) {
    if (q.project === project.id) questById.set(q.id, q)
  }

  const nowItems: Doing[] = []
  const nowQuestByKey: Record<string, string> = {}
  const nowHrefByKey: Record<string, string> = {}
  const serverHits = new Map<string, number>()

  for (const a of scope.agents) {
    if (cityIds && (!a.questId || !cityIds.has(a.questId))) continue
    const whoClean = angelCopy(a.who)
    const doesClean = angelCopy(a.does)
    const genericDoes = /^the angel verifies the change/i.test(doesClean) || /^joins it with/i.test(doesClean)
    const who = a.kind === "judge" && a.questN !== undefined ? `Angel · #${a.questN}` : whoClean
    const qTitle = a.questId ? questById.get(a.questId)?.title : undefined
    const does = genericDoes && qTitle ? qTitle : doesClean
    nowItems.push({ ...a, who, does })
    if (a.questId) {
      nowQuestByKey[a.key] = a.questId
    } else {
      nowHrefByKey[a.key] = `w/${project.id}/chat`
    }
    if (a.server) serverHits.set(a.server, (serverHits.get(a.server) ?? 0) + 1)
  }

  // Next to go live: Angel / going-live first, then lowest ETA (from status.ts eta())
  const running = cityIds ? glance.running.filter(q => cityIds.has(q.id)) : glance.running
  const nextLive: NextLiveItem[] = running
    .map(qg => {
      const detail = modelById[qg.id]
      const qDetail = detail?.kind === "quest" ? detail : undefined
      const st: AtlasState = qDetail ? qDetail.state : "building"
      const qEta = qDetail?.eta
      const etaSeen = qEta?.short ? shortEtaSeen(qEta, qg.id) : undefined
      const etaMin = qEta?.known ? qEta.middle / 60_000 : (st === "judging" ? 15 : 999)
      return {
        id: qg.id,
        n: qg.n,
        title: qg.title,
        state: st,
        stateText: angelCopy(qg.state),
        ...(qEta?.short ? { eta: qEta.short } : {}),
        ...(etaSeen && etaSeen.text === qEta?.short ? { etaSeen } : {}),
        etaMin,
      }
    })
    .sort((a, b) => {
      const aScore = (a.state === "judging" ? -20 : 0) + a.etaMin
      const bScore = (b.state === "judging" ? -20 : 0) + b.etaMin
      return aScore - bScore || b.n - a.n
    })
    .slice(0, 6)

  // Quests delivered today
  const liveToday: LiveTodayItem[] = []
  for (const q of questById.values()) {
    if (q.state !== "delivered" || (cityIds && !cityIds.has(q.id))) continue
    const at = q.ended ?? q.at
    if (!isSameDay(at, clockNow)) continue
    liveToday.push({ id: q.id, n: q.n, title: q.title, at, href: questPath(q) })
  }
  liveToday.sort((a, b) => b.at - a.at)

  // Servers carrying work or available in fleet (agents per server come from the same shared list)
  const servers: ServerSummaryItem[] = live.server
    .map(s => ({
      name: s.id,
      up: s.on && (s.load ? s.load.online : true),
      active: serverHits.get(s.id) ?? 0,
    }))
    .sort((a, b) => b.active - a.active || Number(b.up) - Number(a.up) || a.name.localeCompare(b.name))
    .slice(0, 6)

  const citadelOverview: CitadelOverview = {
    now: nowItems,
    nowQuestByKey,
    nowHrefByKey,
    nextLive,
    liveToday: liveToday.slice(0, 5),
    servers,
    stats: glance.stats,
    clockNow,
  }
  return {
    citadelOverview,
    runningCount: scope.running,
    waiting: scope.waiting, today: liveToday.length,
    agentsCount: scope.agentsCount,
    needsCount: scope.needsYou,
  }
}

/** Blood Atlas header bar. */
export function AtlasHead({
  project,
  runningCount,
  pulse = true,
  progress,
  onBack,
  onSetup,
}: {
  project: Project
  runningCount: number
  progress?: { level?: number; specialty?: string; delivered?: number; nextAt?: number; needs: number; waiting: number; today: number; open: () => void }
  pulse?: boolean
  onBack?: () => void
  onSetup?: () => void
}) {
  const { strength } = useSyncExternalStore(subscribePrefs, prefs, prefs)
  const counts = progress && formatCountLine({ needsYou: progress.needs, forOwner: 0, running: 0, waiting: progress.waiting })
  const summary = progress && [counts, `${progress.today} live today`].filter(Boolean).join(" · ")
  const cleanRepo = project.url?.replace(/^(https:\/\/|ssh:\/\/|git@)/, "").replace(/\.git$/, "")
  return (
    <header className="bar-top atlas-head">
      <Button
        kind="quiet"
        size="sm"
        className="back atlas-head-icon"
        aria-label="All Gods"
        icon={<Glyph name="back" size={16} />}
        onClick={onBack ?? (() => go("menu"))}
      >
        {""}
      </Button>
      <Tile kind="workspace" id={project.id} />
      <div className="who">
        <div className="atlas-who-line">
          <h1>{project.name}</h1>
          {progress?.level && <span className="atlas-level">
            Lv {progress.level}
            {progress.nextAt && progress.delivered !== undefined &&
              <progress aria-hidden="true" value={progress.delivered} max={progress.nextAt} />}
            <span>{progress.specialty}</span>
          </span>}
          {runningCount > 0 && (
            <Tag tone="run" size="sm" pulse={pulse && strength !== "none"}>
              {runningCount} running
            </Tag>
          )}
        </div>
        {progress ? <small className="atlas-totals" aria-hidden="true">
          <span>{summary}</span>
          <span className="atlas-compact">
            {progress.needs > 0 && <span><Glyph name="you" size={12} />{progress.needs}</span>}
            {progress.waiting > 0 && <span><Glyph name="clock" size={12} />{progress.waiting}</span>}
            <span>{progress.today} live today</span>
          </span>
        </small> : cleanRepo && <small>{cleanRepo}</small>}
        {progress && <button type="button" className="atlas-progress" onClick={progress.open}
          aria-label={`View progress, ${runningCount} running, ${summary}. Level ${progress.level}, ${progress.specialty || project.name}. Map upgrades`} />}
      </div>
      <nav className="atlas-nav" aria-label="Workspace views">
        <a className="gk-btn" data-kind="quiet" data-size="sm" href={`#w/${project.id}/chat`}>
          <Glyph name="chat" size={15} />
          <span>God</span>
        </a>
        <a className="gk-btn" data-kind="quiet" data-size="sm" href={`#w/${project.id}/board`}>
          <Glyph name="quests" size={15} />
          <span>List</span>
        </a>
      </nav>
      <Button
        kind="quiet"
        size="sm"
        className="atlas-head-icon"
        aria-label="Settings of the workspace"
        title="Workspace settings"
        icon={<Glyph name="tune" size={16} />}
        onClick={onSetup ?? (() => go(`w/${project.id}/setup`))}
      >
        {""}
      </Button>
    </header>
  )
}

export default function Atlas({ project }: { project: Project }) {
  const live = useLiveSlice(s => ({
    me: s.me,
    wrong: s.wrong,
    project: s.project,
    quest: s.quest,
    message: s.message,
    user: s.user,
    leader: s.leader,
    routine: s.routine,
    server: s.server,
    settings: s.settings,
    seen: s.seen,
    state: s.state,
    hellos: s.hellos,
    speech: s.speech,
  }))
  const tasks = useAllTasks()
  const outbox = useOutbox()
  const sendingId = useSendingId()
  const wide = useIsWide()
  const pageHidden = usePageHidden()
  const clockNow = useClock()
  const etaNow = useSlowClock()

  const route = useRoute()
  const routed = useMemo(() => citadelRoute(route, project.id), [route, project.id])
  // useRoute returns a new snapshot for each navigation, including Back and Forward.
  const [local, setLocal] = useState<{ route: Route; selection: NonNullable<Selection> } | null>(null)
  const selection = local?.route === route ? local.selection : routed?.selection ?? null
  const setSelection = useCallback((selection: Selection) => setLocal(selection ? { route, selection } : null), [route])
  const [announcement, setAnnouncement] = useState("")
  const [slotState, setSlotState] = useState<{ projectId: string; memory: SlotMemory | undefined }>(() => ({
    projectId: project.id,
    memory: readSlotMemory(project.id),
  }))

  const sheetRef = useRef<HTMLElement | null>(null)
  const workspaceRef = useRef<HTMLDivElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const previousPlace = useRef<string | undefined>(undefined)
  const [answerTick, setAnswerTick] = useState(0)
  useEffect(() => subscribeAnswer(() => setAnswerTick(t => t + 1)), [])
  const isSheetAnswerActive = useCallback(() => {
    const sheet = sheetRef.current
    const session = activeAnswer()
    return !!sheet && !!session && sheet.contains(session.root)
  }, [])
  useEffect(() => {
    returnFocusRef.current = null
    if (routed && !isSheetAnswerActive()) headingRef.current?.focus({ preventScroll: true })
  }, [route, routed, isSheetAnswerActive])

  const target = useCallback((_text: string) => ({ project: project.id }), [project.id])

  const sending = useMemo(
    () => outbox.filter(m => m.person === live.me?.id && m.target.project === project.id && m.chat === project.id),
    [outbox, live.me?.id, project.id],
  )

  const [expiryTick, setExpiryTick] = useState(() => Date.now())
  const lastFiredExpiryRef = useRef<number | undefined>(undefined)

  const worldNow = useMemo(() => Date.now(), [
    clockNow,
    expiryTick,
    project.id,
    live.quest,
    live.leader,
    live.state,
    live.hellos,
    live.seen,
    pageHidden,
  ])

  const allCounts = liveCounts({ ...live, task: tasks }, tasks, worldNow)
  const scope = allCounts.forProject(project.id)

  const model = useMemo(
    () => atlasModel({
      project,
      quests: live.quest,
      tasks,
      messages: live.message,
      sending,
      leaders: live.leader,
      servers: live.server,
      now: etaNow,
    }),
    [project, live.quest, tasks, live.message, sending, live.leader, live.server, etaNow],
  )

  const reviews = useMemo(
    () => cathedralReviews(project.id, live.quest, tasks),
    [project.id, live.quest, tasks],
  )

  const localMemory = slotState.projectId === project.id ? slotState.memory : readSlotMemory(project.id)
  const memory = project.places ?? localMemory

  const world = useMemo(
    () => worldModel({
      project,
      quests: live.quest,
      leaders: live.leader,
      scope,
      model,
      memory,
      now: worldNow,
    }),
    [project, live.quest, live.leader, scope, model, memory, worldNow],
  )

  useEffect(() => {
    const next = world.nextExpiry
    if (next === undefined || !Number.isFinite(next) || pageHidden || live.state !== "open" || !live.seen) {
      lastFiredExpiryRef.current = undefined
      return
    }
    const delay = next - Date.now()
    if (delay <= 0) {
      if (lastFiredExpiryRef.current === next) return
      const timer = setTimeout(() => {
        lastFiredExpiryRef.current = next
        setExpiryTick(Date.now())
      }, 0)
      return () => clearTimeout(timer)
    }
    lastFiredExpiryRef.current = undefined
    const wait = Math.min(delay, 2_147_483_647)
    const timer = setTimeout(() => {
      setExpiryTick(Date.now())
    }, wait)
    return () => clearTimeout(timer)
  }, [world.nextExpiry, expiryTick, project.id, pageHidden, live.state, live.seen])

  const stage = atlasStage(route, project.id, world.cities, world.historyCities)
  const inCity = stage.kind === "city"
  const city = stage.city
  useEffect(() => {
    const previous = previousPlace.current
    previousPlace.current = routed ? "citadel" : city?.id
    if (routed || isSheetAnswerActive()) return
    if (inCity) {
      if (document.activeElement === document.body) {
        document.querySelector<HTMLElement>(".atlas-city-back")?.focus({ preventScroll: true })
      }
    } else if (previous) {
      const button = document.querySelector<HTMLElement>(`button:is(.atlas-city, .atlas-citadel)[data-place="${CSS.escape(previous)}"]`)
      // WorldMap normally pans to focused places. Restoring focus must leave the camera alone.
      button?.addEventListener("focusin", e => e.stopPropagation(), { once: true })
      button?.focus({ preventScroll: true })
    }
  }, [inCity, city?.id, live.seen, routed])

  const realm = useGrowth(world, project)
  const nextMemory = useMemo(() => remember(world, memory), [world, memory])
  useEffect(() => {
    const copy = project.places ?? nextMemory
    const changed = !sameValue(localMemory, copy)
    if (changed) writeSlotMemory(project.id, copy)
    if (changed || slotState.projectId !== project.id) {
      setSlotState({ projectId: project.id, memory: copy })
    }
  }, [project.id, project.places, localMemory, nextMemory, slotState.projectId])

  useEffect(() => {
    if (live.state !== "open" || !live.seen || project.archived) return
    const proposal = proposePlaces(project, nextMemory, live.leader, live.quest)
    if (!proposal) return

    if (placesHello !== live.hellos) {
      placesHello = live.hellos
      sentPlaces.clear()
    }
    const fields = Object.keys(proposal).sort().map(field => {
      const { slot, founder } = proposal[field]!
      return [field, slot, founder]
    })
    const key = JSON.stringify([project.id, fields])
    if (sentPlaces.has(key)) return
    sentPlaces.add(key)
    // Only the live project updates the map. A late reply or refusal changes nothing.
    void change("places", { project: project.id, places: proposal })
  }, [project, nextMemory, live.leader, live.quest, live.state, live.seen, live.hellos])

  const needs = useMemo(
    () => needsEntries(project, live.quest, tasks, clockNow, {
      scope,
      messages: live.message,
      users: live.user,
      settings: live.settings[0],
    }),
    [project, live.quest, tasks, clockNow, scope, live.message, live.user, live.settings],
  )

  const stripEntries = useMemo(
    () => inCity ? needs.filter(entry => entry.messageQuestion || city?.quests.includes(entry.id)) : needs,
    [inCity, needs, city],
  )

  const questionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const entry of stripEntries) {
      if (entry.messageQuestion?.note.id) ids.add(entry.messageQuestion.note.id)
    }
    return ids
  }, [stripEntries])

  const progressRows = useMemo(
    () => messageProgress({
      project,
      person: live.me?.id,
      messages: live.message,
      quests: live.quest,
      outbox,
      questionIds,
      sendingId,
    }),
    [project, live.me?.id, live.message, live.quest, outbox, questionIds, sendingId],
  )

  const questById = useMemo(() => {
    const map = new Map<string, Quest>()
    for (const q of live.quest) {
      if (q.project === project.id) map.set(q.id, q)
    }
    return map
  }, [live.quest, project.id])

  const unseen = useMemo(
    () => latestUnseenReply(project.id, live.message, chatSeenAt(project.id)),
    [project.id, live.message],
  )

  const overviewCity = wide && !selection ? city : undefined
  const showPriorities = wide && !inCity && !selection
  const panelCity = wide ? city?.id : undefined
  const [workersExpanded, setWorkersExpanded] = useState(false)
  const panelOrigin = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    panelOrigin.current = undefined
    setWorkersExpanded(false)
  }, [route, panelCity])

  // Focus the new detail, then the remounted city or priority row on dismissal.
  useLayoutEffect(() => {
    const row = panelOrigin.current
    if (!row || isSheetAnswerActive()) return
    if (selection) {
      headingRef.current?.focus({ preventScroll: true })
      return
    }
    panelOrigin.current = undefined
    const button = workspaceRef.current?.querySelector<HTMLButtonElement>(`button[data-panel-row="${CSS.escape(row)}"]`)
    const target = button?.getClientRects().length ? button : headingRef.current ?? document.querySelector<HTMLButtonElement>(".atlas-progress")
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [selection, isSheetAnswerActive])

  const { citadelOverview, runningCount, needsCount, waiting, today } = useMemo(
    () => buildAtlasOverview(project, live, tasks, clockNow, model.byId, overviewCity),
    [project, live, tasks, clockNow, model.byId, overviewCity],
  )

  // Politely announce whenever a new quest enters "Needs you"
  const prevNeedsRef = useRef<Set<string> | null>(null)
  useEffect(() => {
    const ids = new Set(needs.map(e => e.id))
    const prev = prevNeedsRef.current
    prevNeedsRef.current = ids
    if (!prev) return
    const added = needs.filter(e => !prev.has(e.id))
    if (!added.length) return
    const first = added[0]!
    setAnnouncement(
      added.length === 1
        ? `Needs you: ${first.title}. ${first.you}`
        : `${added.length} new quests need you, starting with ${first.title}. ${first.you}`,
    )
  }, [needs])

  const findQuestFromWish = useCallback((messageId: string): Quest | undefined => {
    for (const q of questById.values()) {
      if (q.notes?.includes(messageId) && model.byId[q.id]) return q
    }
    const msg = live.message.find(m => m.id === messageId && m.project === project.id)
    if (msg?.became?.kind === "quest" && msg.became.quest) {
      const q = questById.get(msg.became.quest)
      if (q && model.byId[q.id]) return q
    }
    return undefined
  }, [questById, model.byId, live.message, project.id])

  useEffect(() => {
    if (!selection || isSheetAnswerActive()) return
    if (selection.kind === "quest") {
      if (!model.byId[selection.questId]) setSelection(null)
    } else if (selection.kind === "wish") {
      const became = findQuestFromWish(selection.messageId)
      if (became) {
        setSelection({ kind: "quest", questId: became.id })
        return
      }
      const inModel = !!model.byId[`wish-${selection.messageId}`]
      const inMessages = live.message.some(m => m.id === selection.messageId && m.project === project.id)
      const inOutbox = sending.some(s => s.id === selection.messageId)
      if (!inModel && !inMessages && !inOutbox) {
        setSelection(null)
      }
    } else if (selection.kind === "question") {
      if (!stripEntries.some(e => e.id === selection.key && e.messageQuestion)) setSelection(null)
    } else if (selection.kind === "needs") {
      if (!stripEntries.length) setSelection(null)
    }
  }, [selection, setSelection, model.byId, live.message, project.id, sending, stripEntries, findQuestFromWish, isSheetAnswerActive, answerTick])

  const focusSheetSoon = useCallback(() => {
    requestAnimationFrame(() => {
      if (isSheetAnswerActive()) return
      headingRef.current?.focus({ preventScroll: true })
    })
  }, [isSheetAnswerActive])

  const openSelection = useCallback((next: Selection, panelRow?: string) => {
    panelOrigin.current = panelRow
    if (panelRow) {
      returnFocusRef.current = null
    } else if (typeof document !== "undefined") {
      const active = document.activeElement
      if (active instanceof HTMLElement && !sheetRef.current?.contains(active)) {
        returnFocusRef.current = active
      }
    }
    setSelection(next)
    if (next && !wide) focusSheetSoon()
  }, [wide, focusSheetSoon, setSelection])

  const closeSheet = useCallback(() => {
    setSelection(null)
    if (routed) return go(routed.closeTo)
    const back = returnFocusRef.current
    returnFocusRef.current = null
    if (back && back.isConnected) {
      requestAnimationFrame(() => {
        if (!isSheetAnswerActive()) back.focus({ preventScroll: true })
      })
    }
  }, [routed, setSelection, isSheetAnswerActive])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector("dialog[open]")) return
      const target = e.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest(".atlas .write"))) {
        e.stopPropagation()
        return
      }
      if ((target as Element | null)?.closest?.("input, textarea, select")) return
      dismissAtlasSheet(e, selection !== null, closeSheet)
    }
    // Before the app's window listener, which handles an unconsumed Escape via escapeTarget.
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [selection, closeSheet])

  const selectQuest = useCallback((questId: string, panelRow?: string) => {
    if (stripEntries.some(e => e.id === questId && e.messageQuestion)) openSelection({ kind: "question", key: questId })
    else openSelection({ kind: "quest", questId }, panelRow)
  }, [openSelection, stripEntries])

  const selectCitadel = useCallback(() => {
    openSelection({ kind: "citadel" })
  }, [openSelection])

  const openNeedsSheet = useCallback(() => {
    openSelection({ kind: "needs" })
  }, [openSelection])

  const openQuestion = useCallback((messageId: string) => {
    const entry = stripEntries.find(e => e.messageQuestion?.note.id === messageId)
    if (entry) openSelection({ kind: "question", key: entry.id })
  }, [stripEntries, openSelection])

  const clearSelection = useCallback(() => {
    if (selection !== null) closeSheet()
  }, [selection, closeSheet])

  const onTell = useCallback((id: string, what: string, text?: string) => {
    return order("quest", { id, what, ...reviewed(questById.get(id), project), ...(text !== undefined ? { text } : {}) })
  }, [questById, project])

  const onAct = useCallback((id: string, act: StatusAction) => {
    order("quest", { id, what: act.what, ...reviewed(questById.get(id), project), ...(act.text !== undefined ? { text: act.text } : {}) })
  }, [questById, project])

  const buildQuestSheet = useCallback((questId: string) => {
    const sheet = questSheet(questId, questById, model.byId, !!project.archived)
    return sheet && { ...sheet, tasks: tasks.filter(t => t.quest === questId) }
  }, [questById, model.byId, project.archived, tasks])

  const selectCity = useCallback((cityId: string) => {
    activateCity(project.id, world.cities, cityId, buildQuestSheet, selectQuest, go)
  }, [project.id, world.cities, buildQuestSheet, selectQuest])

  const buildCitadelSheet = (): SheetData => {
    const stuck = model.citadel.stuckIds
      .map(id => {
        const q = questById.get(id)
        const d = model.byId[id]
        return q && d?.kind === "quest" ? { quest: q, status: d.status } : null
      })
      .filter((x): x is { quest: Quest; status: Status } => x !== null)
    const here = buildCitadelHere(world.citadel, {
      projectId: project.id,
      questById,
      modelById: model.byId,
      questGroup: allCounts.questGroup,
      archived: !!project.archived,
    })
    return {
      kind: "citadel",
      project,
      delivered: model.citadel.delivered,
      stuck,
      archived: !!project.archived,
      overview: citadelOverview,
      ...(here.quests.length > 0 || here.wishes.length > 0 ? { here } : {}),
    }
  }

  const buildNeedSheet = (id: string): SheetData | null => {
    const question = stripEntries.find(e => e.id === id)?.messageQuestion
    return question && (isOwner(live.me) || project.projectOwner) ? { kind: "question", ...question, workspace: project.name } : buildQuestSheet(id)
  }
  let sheetData: SheetData | null = null
  if (selection) {
    if (selection.kind === "quest") {
      sheetData = buildQuestSheet(selection.questId)
    } else if (selection.kind === "question") {
      sheetData = buildNeedSheet(selection.key)
    } else if (selection.kind === "wish") {
      const became = findQuestFromWish(selection.messageId)
      if (became) {
        sheetData = buildQuestSheet(became.id)
      } else {
        const msg = live.message.find(m => m.id === selection.messageId && m.project === project.id)
        const queued = sending.find(s => s.id === selection.messageId)
        let statusKind: WishStatusKind = "with-god"
        let why: string | undefined
        let steeredQuest: Quest | undefined
        if (msg) {
          if (msg.note === "open" && !msg.wake) {
            if (msg.state === "failed") statusKind = "failed"
            else if (project.reading?.includes(msg.id)) statusKind = "reading"
            else statusKind = "with-god"
          } else if (msg.became?.kind === "answer") {
            statusKind = "answered"
          } else if (msg.became?.kind === "dropped") {
            statusKind = "dropped"
            why = msg.became.why
          } else if (msg.became?.kind === "steer") {
            statusKind = "steered"
            steeredQuest = msg.became.quest ? questById.get(msg.became.quest) : undefined
          } else {
            statusKind = "done"
          }
        } else if (queued) {
          statusKind = queued.wrong ? "failed" : "sending"
          why = queued.wrong
        }
        sheetData = {
          kind: "wish",
          messageId: selection.messageId,
          projectId: project.id,
          text: msg?.text ?? queued?.text ?? selection.text,
          statusKind,
          why,
          steeredQuest,
        }
      }
    } else if (selection.kind === "citadel") {
      sheetData = buildCitadelSheet()
    } else if (selection.kind === "needs") {
      sheetData = { kind: "needs", entries: stripEntries }
    }
  } else if (wide && city) {
    const leaderNames = city.leaders.flatMap(id => {
      const leader = live.leader.find(l => l.project === project.id && l.id === id)
      return leader ? [leader.name] : []
    })
    sheetData = { kind: "city", city, archived: !!project.archived, leaderNames, overview: citadelOverview }
  }

  const sheetOpen = sheetData !== null
  const canClose = !wide || selection !== null

  const cityIdForQuest = (questId: string): string | null => {
    const city = world.cities.find(c => c.quests.includes(questId))
    if (city) return city.id
    if (world.citadel.quests.includes(questId)) return "citadel"
    return null
  }

  const activeSelectedId: string | null =
    sheetData?.kind === "city" ? sheetData.city.id
      : sheetData?.kind === "citadel" ? "citadel"
      : sheetData?.kind === "quest" ? cityIdForQuest(sheetData.quest.id)
      : sheetData?.kind === "wish"
        && (world.citadel.wishes.includes(sheetData.messageId) || world.citadel.wishes.includes(`wish-${sheetData.messageId}`))
        ? "citadel"
      : null

  return <main className="atlas" data-project={project.id} data-realm={realm.style} data-level={realm.level} data-hidden={pageHidden || undefined} data-in-city={inCity || undefined}>
    <style>{css}</style>
    <AtlasHead project={project} runningCount={runningCount} progress={inCity ? undefined : {
      level: realm.level, specialty: realm.specialty, delivered: realm.delivered, nextAt: realm.nextAt,
      needs: needsCount, waiting, today, open: selectCitadel,
    }} pulse={!inCity && !pageHidden} />

    <NeedsStrip
      project={project}
      entries={stripEntries}
      onOpen={selectQuest}
      onOpenHref={go}
      onMore={openNeedsSheet}
      moreOpen={selection?.kind === "needs"}
    />

    <div ref={workspaceRef} className="atlas-workspace" style={inCity && !city ? { gridTemplateColumns: "minmax(0, 1fr)" } : undefined}>
      <div className="atlas-stage-col">
        {inCity ? (city || live.seen ? <CityView
          key={route.cityKey}
          projectId={project.id}
          city={city}
          cards={city ? cityCards(city, questById, model.byId, allCounts.questGroup, !!project.archived, world) : []}
          marked={route.quest || undefined}
          hidden={pageHidden}
          owner={isOwner(live.me)}
        /> : <p role="status">Opening city…</p>) : <WorldMap
          project={project}
          world={world}
          reviews={reviews}
          realmStyle={realm.style}
          selectedId={sheetOpen ? activeSelectedId : null}
          announcement={announcement}
          onSelectCity={selectCity}
          onSelectCitadel={selectCitadel}
          onClearSelection={clearSelection}
        />}

        {!inCity && !project.archived && <QuestProgress key={project.id} model={model} owner={isOwner(live.me)} select={selectQuest} />}
        {unseen && unseen.id !== stripEntries[0]?.messageQuestion?.note.id && <a className="atlas-reply" href={`#w/${project.id}/chat/${unseen.id}`}>
          <Glyph name="chat" size={14} />
          <span className="atlas-reply-who">God</span>
          <span className="atlas-reply-text">{oneLineReply(unseen)}</span>
        </a>}

        {project.archived ? <>
          <Outbox chat={project.id} open={live.state === "open"} />
          <div className="archived-bar" role="status">
            <p>This workspace is archived. Nothing runs.</p>
            <Button kind="main" size="sm" onClick={() => order("project", { id: project.id, archived: false })}>
              Bring it back
            </Button>
          </div>
        </> : <Composer
          chat={project.id}
          target={target}
          names={EMPTY_NAMES}
          speech={live.speech}
          open={live.state === "open"}
          placeholder="Ask God…"
          renderOutbox={onEdit => (
            <MessageProgressList
              project={project}
              projects={live.project}
              rows={progressRows}
              open={live.state === "open"}
              person={live.me?.id}
              guest={!isOwner(live.me)}
              onEdit={onEdit}
              onOpenQuestion={openQuestion}
            />
          )}
        />}
      </div>

      {showPriorities && <MapPriorities
        needs={stripEntries}
        project={project}
        model={model}
        onSelectQuest={id => selectQuest(id, id)}
      />}
      <AtlasSheetView
        data={sheetData}
        growthPanel={<GrowthPanel world={world} project={project} growth={realm} />}
        offline={live.state !== "open"}
        owner={isOwner(live.me)} projectOwner={project.projectOwner}
        error={live.wrong}
        open={sheetOpen}
        canClose={canClose}
        onClose={closeSheet}
        onTell={onTell}
        onAct={onAct}
        onSelectQuest={selectQuest}
        cityWorkers={{ expanded: workersExpanded, toggle: () => setWorkersExpanded(value => !value) }}
        onOpenHref={go}
        sheetRef={sheetRef}
        headingRef={headingRef}
      />
    </div>
  </main>
}
