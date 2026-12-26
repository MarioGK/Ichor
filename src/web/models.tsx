/** Shared model catalog hook and reusable searchable model selector (popover on desktop, bottom sheet on phone). */
import { Button } from "./game/kit.tsx"
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { MODEL_SPEC_RE, type Model, type ModelList, type ModelServer, type ModelSound, type ServerCatalog } from "../model-list.ts"
import { historyLine, MIN_TASKS, modelHistory, recentModelHistory, type ModelReport, type ModelStats } from "../model-history.ts"
import { familyOf, goodFor, isThere, label, splitModel } from "../model-words.ts"
import type { Settings, Tier } from "../types.ts"
import { holds, liveSnapshot, onLive, order, useAllTasks, useLiveSlice } from "./live.ts"
import { LevelColumn } from "./model-levels.tsx"
import { findModels, HOME, listFor, markOf, providerLabels, railOf, startRail } from "./model-rail.ts"
import "./models.css"
import { TeachLink } from "./teach/link.tsx"
import { clock, Icon, short } from "./ui.tsx"

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

const STALE_MS = 10 * 60_000
const CHECK_MS = 60_000
const RECOVERY_DELAYS_MS = [1_500, 2_500, 4_000, 6_000, 8_000, 10_000, 15_000]
const PHONE_MAX = 640

export type ModelLimit = {
  /** Active limit across the model (from settings.limits or all runnable servers). */
  until?: number
  /** Active limits on a subset of runnable servers when others are still free. */
  partial?: { id: string; until: number }[]
}

export type CatalogModel = Model & {
  limit?: ModelLimit
}

export type ModelsHook = {
  list: ModelList | undefined
  models: CatalogModel[]
  servers: ServerCatalog[]
  at: number
  loading: boolean
  refreshing: boolean
  error: string
  refresh?: () => Promise<void>
}

type StoreState = {
  list: ModelList | undefined
  loading: boolean
  refreshing: boolean
  error: string
  fetchedAt: number
}

const INITIAL_STORE: StoreState = {
  list: undefined,
  loading: false,
  refreshing: false,
  error: "",
  fetchedAt: 0,
}

let store: StoreState = INITIAL_STORE
const storeListeners = new Set<() => void>()
let inflight: Promise<void> | undefined
let refreshInflight: Promise<void> | undefined
let lastHello = 0
let ownerNow = false
let staleTimer: ReturnType<typeof setInterval> | undefined
let recoveryTimer: ReturnType<typeof setTimeout> | undefined
let recoveryGen = 0

function cancelRecovery() {
  recoveryGen++
  if (recoveryTimer !== undefined) {
    clearTimeout(recoveryTimer)
    recoveryTimer = undefined
  }
}

async function fetchModelList(): Promise<ModelList | undefined> {
  const res = await fetch("/models", { credentials: "same-origin" })
  if (!res.ok) return undefined
  return await res.json() as ModelList
}

function isNewerList(list: ModelList, prevAt: number): boolean {
  return list.at > prevAt || (!store.list && list.models.length > 0)
}

function scheduleRecovery(prevAt: number, gen: number, step = 0) {
  if (gen !== recoveryGen || !ownerNow || !storeListeners.size || step >= RECOVERY_DELAYS_MS.length) return
  recoveryTimer = setTimeout(() => {
    recoveryTimer = undefined
    if (gen !== recoveryGen || !ownerNow || !storeListeners.size || refreshInflight) return
    void (async () => {
      try {
        const list = await fetchModelList()
        if (gen !== recoveryGen) return
        if (list && isNewerList(list, prevAt)) {
          cancelRecovery()
          setStore({ list, loading: false, error: "", fetchedAt: Date.now() })
          return
        }
      } catch {}
      scheduleRecovery(prevAt, gen, step + 1)
    })()
  }, RECOVERY_DELAYS_MS[step]!)
}

function setStore(patch: Partial<StoreState>) {
  store = { ...store, ...patch }
  for (const f of storeListeners) f()
}

function subscribeStore(f: () => void) {
  storeListeners.add(f)
  if (storeListeners.size === 1 && typeof window !== "undefined") {
    staleTimer = setInterval(() => {
      if (ownerNow && store.fetchedAt > 0 && Date.now() - store.fetchedAt >= STALE_MS) void loadModels()
    }, CHECK_MS)
    document.addEventListener("visibilitychange", onVisible)
  }
  return () => {
    storeListeners.delete(f)
    if (!storeListeners.size) {
      clearInterval(staleTimer)
      staleTimer = undefined
      cancelRecovery()
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible)
    }
  }
}

function onVisible() {
  if (!document.hidden && ownerNow && store.fetchedAt > 0 && Date.now() - store.fetchedAt >= STALE_MS) {
    void loadModels()
  }
}

async function loadModels(): Promise<void> {
  if (typeof window === "undefined" || typeof fetch === "undefined") return
  if (inflight) return inflight
  const run = (async () => {
    setStore({ loading: !store.list, error: "" })
    try {
      const res = await fetch("/models", { credentials: "same-origin" })
      if (!res.ok) {
        const data = await res.json().catch(() => null) as { wrong?: unknown } | null
        throw new Error(typeof data?.wrong === "string" && data.wrong ? data.wrong : "Could not read the model list.")
      }
      const list = await res.json() as ModelList
      cancelRecovery()
      setStore({ list, loading: false, error: "", fetchedAt: Date.now() })
    } catch (e) {
      setStore({
        loading: false,
        error: e instanceof Error && e.message ? e.message : "Could not read the model list.",
        fetchedAt: Date.now(),
      })
    }
  })().finally(() => { inflight = undefined })
  inflight = run
  return run
}

async function refreshModelsNow(): Promise<void> {
  if (typeof window === "undefined" || typeof fetch === "undefined") return
  if (refreshInflight) return refreshInflight
  cancelRecovery()
  const prevAt = store.list?.at ?? 0
  const run = (async () => {
    setStore({ refreshing: true, error: "" })
    let status = 0
    try {
      const res = await fetch("/models/refresh", { method: "POST", credentials: "same-origin" })
      status = res.status
      if (!res.ok) {
        const data = await res.json().catch(() => null) as { wrong?: unknown } | null
        throw new Error(typeof data?.wrong === "string" && data.wrong ? data.wrong : "Could not read the model list again.")
      }
      const list = await res.json() as ModelList
      setStore({ list, loading: false, refreshing: false, error: "", fetchedAt: Date.now() })
    } catch (e) {
      const msg = e instanceof Error && e.message ? e.message : "Could not read the model list again."
      const retryable = status === 0 || status >= 500
      if (retryable && ownerNow) {
        try {
          const list = await fetchModelList()
          if (list && isNewerList(list, prevAt)) {
            setStore({ list, loading: false, refreshing: false, error: "", fetchedAt: Date.now() })
            return
          }
        } catch {}
      }
      setStore({ refreshing: false, error: msg })
      if (retryable && ownerNow && storeListeners.size) {
        scheduleRecovery(prevAt, recoveryGen)
      }
    }
  })().finally(() => { refreshInflight = undefined })
  refreshInflight = run
  return run
}

/** Resets shared model-list cache (for tests). */
export function resetModelsStore() {
  cancelRecovery()
  store = INITIAL_STORE
  inflight = undefined
  refreshInflight = undefined
  lastHello = 0
  ownerNow = false
}

// --- Pure helpers for limits, wording, filtering, grouping and levels ---

/** Computes the active limit for a model key from settings.limits (compared without level) and server limits. */
export function limitFor(
  key: string,
  servers: readonly ModelServer[],
  settingsLimits: Settings["limits"] | undefined,
  now = Date.now(),
): ModelLimit | undefined {
  let settingsUntil: number | undefined
  if (Array.isArray(settingsLimits)) {
    for (const entry of settingsLimits) {
      if (!entry || typeof entry.until !== "number" || entry.until <= now) continue
      if (splitModel(entry.model).key === key) {
        settingsUntil = settingsUntil === undefined ? entry.until : Math.max(settingsUntil, entry.until)
      }
    }
  }
  const runnable = servers.filter(s => s.can)
  const limitedServers = runnable
    .filter((s): s is ModelServer & { until: number } => typeof s.until === "number" && s.until > now)
    .map(s => ({ id: s.id, until: s.until }))
  const allRunnableLimited = runnable.length > 0 && limitedServers.length === runnable.length
  const serverAllUntil = allRunnableLimited ? Math.min(...limitedServers.map(s => s.until)) : undefined

  if (settingsUntil !== undefined || serverAllUntil !== undefined) {
    const until = settingsUntil !== undefined && serverAllUntil !== undefined
      ? Math.max(settingsUntil, serverAllUntil)
      : (settingsUntil ?? serverAllUntil)
    return { until }
  }
  if (limitedServers.length > 0) return { partial: limitedServers }
  return undefined
}

/** Merges server model list with live settings.stars and settings.limits (compared without level). */
export function mergeModels(
  list: ModelList | undefined,
  settings: Settings | undefined,
  now = Date.now(),
): { models: CatalogModel[]; servers: ServerCatalog[]; at: number } {
  if (!list) return { models: [], servers: [], at: 0 }
  const ownerStars = Array.isArray(settings?.stars) ? new Set(settings.stars) : undefined
  const models: CatalogModel[] = (list.models ?? []).map(m => ({
    ...m,
    star: ownerStars ? ownerStars.has(m.key) : m.star,
    limit: limitFor(m.key, m.servers, settings?.limits, now),
  }))
  return { models, servers: list.servers ?? [], at: list.at ?? 0 }
}

const noSubscription = () => () => {}

/** Ordinary quest cards need neither live updates nor a catalog request. */
function useModelStore(enabled: boolean) {
  const live = useSyncExternalStore(enabled ? onLive : noSubscription, liveSnapshot, liveSnapshot)
  const sees = enabled && live.seen && !!live.me && live.me.role !== "guest" && live.state !== "locked" && live.state !== "nogod"

  const snap = useSyncExternalStore(enabled ? subscribeStore : noSubscription, () => store, () => INITIAL_STORE)

  useEffect(() => {
    if (!enabled) return
    ownerNow = sees
    if (!sees) return
    const reconnected = lastHello > 0 && live.hellos > lastHello
    lastHello = live.hellos
    const stale = snap.fetchedAt === 0 || Date.now() - snap.fetchedAt >= STALE_MS
    if (reconnected || stale) void loadModels()
  }, [enabled, sees, live.hellos, snap.fetchedAt])

  return { live, snap, sees }
}

export function useModelNames(enabled: boolean) {
  const { snap, sees } = useModelStore(enabled)
  return sees ? snap.list?.models : undefined
}

/** Shared model list with live stars and limits. A guest never fetches; only the owner reads the servers again or sets stars. */
export function useModels(): ModelsHook {
  const { live, snap } = useModelStore(true)

  const settings = live.settings.find(s => s.id === "main")
  const merged = useMemo(() => mergeModels(snap.list, settings), [snap.list, settings])

  return {
    list: snap.list,
    models: merged.models,
    servers: merged.servers,
    at: merged.at,
    loading: snap.loading,
    refreshing: snap.refreshing,
    error: snap.error,
    refresh: live.me?.role === "owner" ? refreshModelsNow : undefined,
  }
}

export function formatUntil(until: number, now = Date.now()): string {
  const d = new Date(until)
  const today = new Date(now)
  const time = clock(until)
  if (d.toDateString() === today.toDateString()) return `At its limit until ${time}`
  const tomorrow = new Date(now + 86_400_000)
  if (d.toDateString() === tomorrow.toDateString()) return `At its limit until tomorrow, ${time}`
  const dayStr = d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })
  return `At its limit until ${dayStr}, ${time}`
}

export function limitNotice(limit: ModelLimit | undefined, now = Date.now()): string | undefined {
  if (!limit) return undefined
  if (limit.until !== undefined && limit.until > now) return formatUntil(limit.until, now)
  if (limit.partial?.length) {
    const resets = new Map<number, string[]>()
    for (const { id, until } of limit.partial) {
      if (until <= now) continue
      const names = resets.get(until) ?? []
      names.push(id)
      resets.set(until, names)
    }
    if (!resets.size) return undefined
    return [...resets].map(([until, names]) => {
      const base = formatUntil(until, now).replace(/^At its limit /, "")
      return `At its limit on ${joinWords(names)} ${base}`
    }).join(". ")
  }
  return undefined
}

export function joinWords(items: readonly string[]): string {
  if (!items.length) return ""
  if (items.length === 1) return items[0]!
  if (items.length === 2) return `${items[0]} and ${items[1]}`
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}

export function formatServers(servers: readonly ModelServer[]): string {
  const can = servers.filter(s => s.can && s.id).map(s => s.id)
  if (!can.length) return ""
  return `on ${joinWords(can)}`
}

export function unavailableWhy(servers: readonly ModelServer[]): string {
  const down = servers.filter(s => !s.can)
  if (!down.length) return "No server can run this model"
  const reasons = [...new Set(down.map(s => s.why?.trim() || "Cannot run on this server"))]
  if (reasons.length === 1) return reasons[0]!
  return down.map(s => `${s.id}: ${s.why?.trim() || "Cannot run on this server"}`).join("; ")
}

export function formatDuration(minutes: number): string {
  if (minutes < 0.05) return "under a minute"
  if (minutes < 0.75) {
    const sec = Math.max(1, Math.round(minutes * 60))
    return sec === 1 ? "1 second" : `${sec} seconds`
  }
  const rounded = Math.max(1, Math.round(minutes))
  return rounded === 1 ? "1 minute" : `${rounded} minutes`
}

/** One plain line summarising what the maker says about sound, what the real try showed, and when. */
export function formatModelSoundLine(sound: ModelSound | undefined, formatWhen: (at: number) => string = short): string {
  if (!sound) return ""
  const makerPart = sound.maker === true
    ? "Maker says it hears sound"
    : sound.maker === false
      ? "Maker says text only"
      : "Maker does not say"
  const when = typeof sound.at === "number" && Number.isFinite(sound.at) && sound.at > 0
    ? ` (${formatWhen(sound.at)})`
    : ""
  const realPart = sound.real === "heard"
    ? `real try heard sound${when}`
    : sound.real === "not"
      ? `real try did not hear sound${when}`
      : "not tried yet"
  return `${makerPart}; ${realPart}.`
}

/** Keeps the current level if the new model supports it, else picks the new model's default (or first level). */
export function nextLevelFor(model: Pick<Model, "levels" | "level">, currentLevel: string | undefined): string | undefined {
  if (!model.levels.length) return undefined
  if (currentLevel && model.levels.includes(currentLevel)) return currentLevel
  if (model.level && model.levels.includes(model.level)) return model.level
  return model.levels[0]
}

export function matchesSearch(m: CatalogModel, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const { id } = splitModel(m.key)
  const fam = familyOf(m) ?? ""
  const hay = `${m.name} ${m.maker} ${m.key} ${id} ${fam.replace(/-/g, " ")} ${fam}`.toLowerCase()
  return q.split(/\s+/).every(tok => hay.includes(tok))
}

export type ModelGroup = {
  id: string
  title: string
  unavailable?: boolean
  items: CatalogModel[]
}

/** Groups filtered models: "In use" and "Favourites" first, then remaining available models by maker, then unavailable at the end. */
export function groupModels(
  models: readonly CatalogModel[],
  query: string,
  inUseValues: readonly string[],
  firstTitle = "In use",
): ModelGroup[] {
  const filtered = models.filter(m => matchesSearch(m, query))
  const inUseOrder: string[] = []
  const inUseSet = new Set<string>()
  for (const v of inUseValues) {
    const k = splitModel(v).key
    if (k && !inUseSet.has(k)) {
      inUseSet.add(k)
      inUseOrder.push(k)
    }
  }

  const avail: CatalogModel[] = []
  const unavail: CatalogModel[] = []
  for (const m of filtered) {
    if (isThere(m)) avail.push(m)
    else unavail.push(m)
  }

  const inUse: CatalogModel[] = []
  const favs: CatalogModel[] = []
  const byMaker = new Map<string, CatalogModel[]>()

  for (const m of avail) {
    if (inUseSet.has(m.key)) inUse.push(m)
    else if (m.star) favs.push(m)
    else {
      const arr = byMaker.get(m.maker)
      if (arr) arr.push(m)
      else byMaker.set(m.maker, [m])
    }
  }

  inUse.sort((a, b) => inUseOrder.indexOf(a.key) - inUseOrder.indexOf(b.key))
  favs.sort((a, b) => a.maker.localeCompare(b.maker) || a.name.localeCompare(b.name))

  const groups: ModelGroup[] = []
  if (inUse.length) groups.push({ id: "in-use", title: firstTitle, items: inUse })
  if (favs.length) groups.push({ id: "favourites", title: "Favourites", items: favs })

  const makers = [...byMaker.keys()].sort((a, b) => a.localeCompare(b))
  for (const maker of makers) {
    const items = byMaker.get(maker)!
    items.sort((a, b) => a.name.localeCompare(b.name))
    groups.push({ id: `maker-${maker}`, title: maker, items })
  }

  if (unavail.length) {
    unavail.sort((a, b) => a.maker.localeCompare(b.maker) || a.name.localeCompare(b.name))
    groups.push({ id: "unavailable", title: "Unavailable", unavailable: true, items: unavail })
  }
  return groups
}

// --- Reusable <ModelPick> component ---

export type ModelPickProps = {
  value: string
  onPick: (value: string) => void
  label: string
  tier?: Tier
  project?: string
  allowNone?: boolean
  small?: boolean
  first?: readonly string[]
  firstTitle?: string
  placeholder?: string
  clearLabel?: string
  notes?: readonly string[]
  hideTriggerLimit?: boolean
  disabled?: boolean
  once?: boolean
  className?: string
  catalog?: ModelsHook
  history?: Record<string, ModelStats>
  report?: ModelReport
  now?: number
  /** Optional open state override for static rendering tests. */
  defaultOpen?: boolean
}

let sheetCounter = 0

type DesktopPos = { top?: number; bottom?: number; left: number; width: number; height: number; maxHeight: number }

function isPhoneViewport(): boolean {
  return typeof window !== "undefined" && window.innerWidth <= PHONE_MAX
}

function computeDesktopPos(btn: HTMLElement | null): DesktopPos | undefined {
  if (!btn || typeof window === "undefined") return undefined
  const rect = btn.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.min(vh <= 520 ? 700 : 600, vw - 16)
  const left = Math.max(8, Math.min(rect.left, vw - width - 8))
  const below = vh - rect.bottom - 14
  const above = rect.top - 14
  // Keep room for a limited current model and a favourite, even beside a header trigger.
  const minimum = vh <= 520 ? Math.min(440, vh - 16) : 340
  if (below >= minimum) {
    const top = Math.max(8, Math.round(rect.bottom + 6))
    const avail = Math.max(0, vh - top - 8)
    const height = Math.min(440, avail)
    return { top, left: Math.round(left), width: Math.round(width), height, maxHeight: height }
  }
  if (above >= minimum) {
    const bottom = Math.max(8, Math.round(vh - rect.top + 6))
    const avail = Math.max(0, vh - bottom - 8)
    const height = Math.min(440, avail)
    return { bottom, left: Math.round(left), width: Math.round(width), height, maxHeight: height }
  }
  // A low window: neither side has room, so the panel lies over the button and uses the window.
  const height = Math.min(440, Math.max(0, vh - 16))
  return { top: 8, left: Math.round(left), width: Math.round(width), height, maxHeight: height }
}

function activeIndexFor(
  models: CatalogModel[],
  railId: string,
  inUse: string[],
  firstTitle: string | undefined,
  key: string,
): number {
  if (!key) return 0
  const gs = listFor(models, railId, inUse, firstTitle)
  const sel = gs.filter(g => !g.unavailable).flatMap(g => g.items.filter(isThere))
  const idx = sel.findIndex(m => m.key === key)
  return idx >= 0 ? idx : 0
}

export function ModelPick({
  value,
  onPick,
  label: ariaLabel,
  tier,
  project,
  allowNone,
  small,
  first,
  firstTitle,
  placeholder,
  clearLabel,
  notes,
  hideTriggerLimit,
  disabled,
  once,
  className,
  catalog,
  history: historyOverride,
  report,
  now,
  defaultOpen,
}: ModelPickProps) {
  const fetched = useModels()
  const cat = catalog ?? fetched
  const { settings, quest } = useLiveSlice(s => ({ settings: s.settings.find(x => x.id === "main"), quest: s.quest }))
  const allTasks = useAllTasks()

  const valueParts = useMemo(() => splitModel(value), [value])
  const inUseValues = useMemo(() => {
    const out: string[] = []
    if (value) out.push(value)
    if (first) for (const v of first) if (v) out.push(v)
    return out
  }, [value, first])

  const [open, setOpen] = useState(!!defaultOpen)
  const [phone, setPhone] = useState(isPhoneViewport)
  const [editingSearch, setEditingSearch] = useState(false)
  const [query, setQuery] = useState("")
  const [rail, setRail] = useState<string>(() => startRail(cat.models, inUseValues))
  const [railFocus, setRailFocus] = useState<string>(() => startRail(cat.models, inUseValues))
  const [active, setActive] = useState<number>(() =>
    activeIndexFor(cat.models, startRail(cat.models, inUseValues), inUseValues, firstTitle, valueParts.key),
  )
  const [draftKey, setDraftKey] = useState(() => valueParts.key)
  const [draftLevel, setDraftLevel] = useState<string | undefined>(() => valueParts.level)
  const [historyKey, setHistoryKey] = useState<string | undefined>()
  const [hearingBusy, setHearingBusy] = useState<Record<string, number>>({})
  const [manualOpen, setManualOpen] = useState(() => cat.models.length === 0)
  const [manualText, setManualText] = useState(() => cat.models.length === 0 ? value : "")
  const [manualErr, setManualErr] = useState("")
  const [pos, setPos] = useState<DesktopPos>()
  const [vv, setVv] = useState<{ height: number; top: number }>()

  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const manualRef = useRef<HTMLInputElement>(null)
  const manualBoxRef = useRef<HTMLDivElement>(null)
  const manualFrameRef = useRef(0)
  const railRef = useRef<HTMLDivElement>(null)
  const railBarRef = useRef<HTMLSpanElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const sheetTokenRef = useRef<string | undefined>(undefined)
  const lastSentRef = useRef(value)
  const prevModelCountRef = useRef(cat.models.length)

  const panelId = useId()
  const listboxId = useId()
  const optBaseId = useId()

  const matchedModel = useMemo(
    () => valueParts.key ? cat.models.find(m => m.key === valueParts.key) : undefined,
    [cat.models, valueParts.key],
  )
  const isCustomTyped = !!value && cat.models.length > 0 && !matchedModel
  const currentLimit = useMemo(() => {
    if (!valueParts.key) return undefined
    if (matchedModel) return matchedModel.limit
    return limitFor(valueParts.key, [], settings?.limits, now)
  }, [valueParts.key, matchedModel, settings?.limits, now])
  const currentLimitText = limitNotice(currentLimit, now)

  // Only an open list shows it, and reading all quests for each closed field makes a page with ten of them slow.
  const recent = useMemo(() => historyOverride ? undefined : report ??
    (open && project ? recentModelHistory(quest, allTasks, project) : undefined),
    [historyOverride, report, open, quest, allTasks, project])
  const stats = useMemo(
    () => historyOverride ?? (open && !recent ? modelHistory(quest, allTasks, project) : {}),
    [historyOverride, recent, open, quest, allTasks, project],
  )

  const trimmedQuery = query.trim()
  const searching = trimmedQuery.length > 0

  const providers = useMemo(() => open ? providerLabels(cat.models) : undefined, [open, cat.models])
  const railEntries = useMemo(() => railOf(cat.models), [cat.models])
  const showRail = cat.models.length > 0 && !searching
  const effectiveRail = railEntries.some(e => e.id === rail)
    ? rail
    : (railEntries[0]?.id ?? HOME)
  const railTabStop = railEntries.some(e => e.id === railFocus)
    ? railFocus
    : effectiveRail

  const groups = useMemo<ModelGroup[]>(() => {
    if (searching) {
      const found = findModels(cat.models, trimmedQuery)
      return found.length ? [{ id: "search", title: "", items: found }] : []
    }
    return listFor(cat.models, effectiveRail, inUseValues, firstTitle)
  }, [cat.models, searching, trimmedQuery, effectiveRail, inUseValues, firstTitle])

  const visibleGroups = useMemo(
    () => groups.filter(g => g.items.length > 0),
    [groups],
  )

  const selectable = useMemo(
    () => visibleGroups.filter(g => !g.unavailable).flatMap(g => g.items.filter(isThere)),
    [visibleGroups],
  )

  const draftModel = useMemo(
    () => draftKey ? cat.models.find(m => m.key === draftKey) : undefined,
    [cat.models, draftKey],
  )

  const safeActive = selectable.length ? Math.min(active, selectable.length - 1) : -1
  const activeModel = safeActive >= 0 ? selectable[safeActive] : undefined
  const activeOptionId = activeModel ? `${optBaseId}-${safeActive}` : undefined

  const close = useCallback((restoreFocus = true, fromPop = false) => {
    setOpen(false)
    const token = sheetTokenRef.current
    sheetTokenRef.current = undefined
    if (token && !fromPop && typeof window !== "undefined" && window.history.state?.ichorModelSheet === token) {
      window.history.back()
    }
    if (restoreFocus && triggerRef.current?.isConnected) {
      triggerRef.current.focus({ preventScroll: true })
    }
  }, [])

  const openPicker = () => {
    if (disabled) return
    if (!catalog && ownerNow && (store.error || (store.fetchedAt > 0 && Date.now() - store.fetchedAt >= STALE_MS))) {
      void loadModels()
    }
    const p = isPhoneViewport()
    setPhone(p)
    setEditingSearch(false)
    setPos(p ? undefined : computeDesktopPos(triggerRef.current))
    setQuery("")
    setHistoryKey(undefined)
    setManualErr("")
    const parts = splitModel(value)
    const nextRail = startRail(cat.models, inUseValues)
    setRail(nextRail)
    setRailFocus(nextRail)
    setDraftKey(parts.key)
    setDraftLevel(parts.level)
    lastSentRef.current = value
    // Keep search ready while the servers answer. Offer manual entry by default only after an empty result.
    const noCatalog = !cat.loading && cat.models.length === 0
    const custom = !!value && cat.models.length > 0 && !cat.models.some(m => m.key === parts.key)
    setManualOpen(noCatalog || custom)
    setManualText(custom || noCatalog ? value : "")
    setActive(activeIndexFor(cat.models, nextRail, inUseValues, firstTitle, parts.key))
    setOpen(true)
  }

  // Keep draft aligned if catalog finishes loading while open.
  useEffect(() => {
    const prev = prevModelCountRef.current
    prevModelCountRef.current = cat.models.length
    if (!open) return
    if (cat.models.length === 0 && !cat.loading) {
      setManualOpen(true)
    } else if (prev === 0 && cat.models.length > 0) {
      const nextRail = startRail(cat.models, inUseValues)
      setRail(nextRail)
      setRailFocus(nextRail)
      setActive(activeIndexFor(cat.models, nextRail, inUseValues, firstTitle, draftKey))
      if (!isCustomTyped && !manualText.trim()) setManualOpen(false)
    }
  }, [open, cat.models, cat.loading, inUseValues, firstTitle, draftKey, isCustomTyped, manualText])

  // Do not reload for a new version while the selector is open.
  useEffect(() => {
    if (!open) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [open])

  // Track desktop positioning, phone sheet scroll lock, visualViewport keyboard, and back gesture.
  useEffect(() => {
    if (!open || typeof window === "undefined") return

    const syncPos = () => {
      const p = isPhoneViewport()
      setPhone(p)
      if (p) {
        setPos(undefined)
        return
      }
      setPos(computeDesktopPos(triggerRef.current))
    }

    syncPos()
    const onScroll = (e: Event) => {
      if (panelRef.current && e.target instanceof Node && panelRef.current.contains(e.target)) return
      syncPos()
    }
    window.addEventListener("resize", syncPos)
    window.addEventListener("scroll", onScroll, true)

    const isP = isPhoneViewport()
    let prevOverflow = ""
    let popHandler: (() => void) | undefined
    let hashHandler: (() => void) | undefined
    let vvSync: (() => void) | undefined

    if (isP) {
      prevOverflow = document.documentElement.style.overflow
      document.documentElement.style.overflow = "hidden"
      document.body.dataset.mpOpen = "1"

      const token = `mp-${++sheetCounter}`
      sheetTokenRef.current = token
      try {
        window.history.pushState({ ...(window.history.state ?? {}), ichorModelSheet: token }, "", window.location.href)
      } catch {}

      popHandler = () => {
        if (sheetTokenRef.current === token) close(true, true)
      }
      hashHandler = () => {
        if (sheetTokenRef.current === token) {
          sheetTokenRef.current = undefined
          setOpen(false)
        }
      }
      window.addEventListener("popstate", popHandler)
      window.addEventListener("hashchange", hashHandler)

      const viewport = window.visualViewport
      if (viewport) {
        vvSync = () => setVv({ height: Math.round(viewport.height), top: Math.round(viewport.offsetTop) })
        vvSync()
        viewport.addEventListener("resize", vvSync)
        viewport.addEventListener("scroll", vvSync)
      }
    }

    return () => {
      window.removeEventListener("resize", syncPos)
      window.removeEventListener("scroll", onScroll, true)
      if (isP) {
        document.documentElement.style.overflow = prevOverflow
        delete document.body.dataset.mpOpen
        if (popHandler) window.removeEventListener("popstate", popHandler)
        if (hashHandler) window.removeEventListener("hashchange", hashHandler)
        if (vvSync && window.visualViewport) {
          window.visualViewport.removeEventListener("resize", vvSync)
          window.visualViewport.removeEventListener("scroll", vvSync)
        }
        setVv(undefined)
      }
    }
  }, [open, close])

  // Initial focus when opened.
  const emptyCatalog = !cat.loading && cat.models.length === 0
  useEffect(() => {
    if (!open || typeof window === "undefined") return
    const raf = requestAnimationFrame(() => {
      if (panelRef.current?.contains(document.activeElement)) return
      if (phone) {
        panelRef.current?.focus()
      } else if (emptyCatalog && manualRef.current) {
        manualRef.current.focus()
      } else {
        searchRef.current?.focus()
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [open, phone, emptyCatalog])

  // Position the active indicator bar on the maker rail before paint.
  useIsoLayoutEffect(() => {
    if (!open || !showRail) return
    const railEl = railRef.current
    const barEl = railBarRef.current
    if (!railEl || !barEl) return
    const btn = railEl.querySelector<HTMLElement>('.mp-rail-btn[aria-pressed="true"]')
    if (!btn) return
    const cssTranslate = typeof getComputedStyle === "function" ? getComputedStyle(barEl).translate : ""
    const hasCssTranslate = !!cssTranslate && cssTranslate !== "none"
    const barOrigin = hasCssTranslate ? barEl.offsetTop : barEl.offsetTop + barEl.offsetHeight / 2
    const y = Math.round(btn.offsetTop + btn.offsetHeight / 2 - barOrigin)
    barEl.style.transform = `translateY(${y}px)`
  }, [open, showRail, effectiveRail, phone, railEntries])

  // Escape & outside-click handling while open.
  useEffect(() => {
    if (!open || typeof window === "undefined") return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.isComposing) return
        e.preventDefault()
        e.stopPropagation()
        close(true)
      }
    }
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target)) return
      if (triggerRef.current?.contains(target)) return
      close(false)
    }
    window.addEventListener("keydown", onKey, true)
    if (!phone) document.addEventListener("mousedown", onPointerDown, true)
    return () => {
      window.removeEventListener("keydown", onKey, true)
      if (!phone) document.removeEventListener("mousedown", onPointerDown, true)
    }
  }, [open, phone, close])

  // Scroll active option into view during keyboard navigation.
  useEffect(() => {
    if (!open || !activeOptionId || typeof document === "undefined") return
    const row = document.getElementById(activeOptionId)
    const body = bodyRef.current
    if (!row || !body) return
    const r = row.getBoundingClientRect()
    const view = body.getBoundingClientRect()
    if (r.top < view.top || r.height > view.height) body.scrollTop += r.top - view.top
    else if (r.bottom > view.bottom) body.scrollTop += r.bottom - view.bottom
  }, [open, activeOptionId])

  const sendIfChanged = (next: string) => {
    if (next !== lastSentRef.current) {
      lastSentRef.current = next
      onPick(next)
    }
  }

  const commit = (next: string) => {
    lastSentRef.current = next
    onPick(next)
    close(true)
  }

  const focusSelectedLevel = () => {
    const panel = panelRef.current
    if (!panel || !panel.isConnected) return
    const target =
      panel.querySelector<HTMLElement>('.mp-levels .mp-level-btn[aria-checked="true"]') ??
      panel.querySelector<HTMLElement>('.mp-levels .mp-level-btn[tabindex="0"]') ??
      panel.querySelector<HTMLElement>('.mp-levels .mp-level-btn:not(:disabled)') ??
      panel.querySelector<HTMLElement>('.mp-levels button:not(:disabled)')
    target?.focus({ preventScroll: phone && !!panel.querySelector(".mp-levels > .mp-limit") })
  }

  const focusPressedRail = () => {
    const btn = railRef.current?.querySelector<HTMLButtonElement>('.mp-rail-btn[aria-pressed="true"]')
    if (btn) {
      const id = btn.dataset.rail
      if (id) setRailFocus(id)
      btn.focus()
    }
  }

  const selectRail = (id: string) => {
    setRail(id)
    setRailFocus(id)
    setActive(0)
    if (bodyRef.current) bodyRef.current.scrollTop = 0
    if (!phone) searchRef.current?.focus()
  }

  const pickModelRow = (m: CatalogModel, forceFocusLevels = false) => {
    if (!isThere(m)) return
    if (phone) searchRef.current?.blur()
    const nextLvl = nextLevelFor(m, draftLevel ?? valueParts.level)
    const nextVal = m.levels.length && nextLvl ? `${m.key}:${nextLvl}` : m.key

    if (once) {
      const isLimited = !!limitNotice(m.limit, now)
      if (!m.levels.length && !isLimited) {
        commit(m.key)
        return
      }
      setDraftKey(m.key)
      setDraftLevel(nextLvl)
      if (!phone || forceFocusLevels || isLimited) {
        requestAnimationFrame(focusSelectedLevel)
      }
      return
    }

    sendIfChanged(nextVal)
    if (!m.levels.length) {
      close(true)
      return
    }
    setDraftKey(m.key)
    setDraftLevel(nextLvl)
    if (!phone || forceFocusLevels) {
      requestAnimationFrame(focusSelectedLevel)
    }
  }

  const pickLevel = (lv: string) => {
    if (!draftModel) return
    setDraftLevel(lv)
    const nextVal = `${draftModel.key}:${lv}`
    // On a limited phone choice only “Use anyway” confirms the draft.
    if (once && phone && draftLimitText) return
    if (once) {
      commit(nextVal)
    } else {
      sendIfChanged(nextVal)
      close(true)
    }
  }

  const altPickRef = useRef<(idx: number) => boolean>(() => false)
  altPickRef.current = (idx: number) => {
    const chosen = selectable[idx]
    if (!chosen) return false
    setActive(idx)
    pickModelRow(chosen, true)
    return true
  }

  // Capture Alt+1..9 while open so app-level workspace shortcuts do not intercept them.
  useIsoLayoutEffect(() => {
    if (!open || typeof window === "undefined") return
    const onAltDigit = (e: KeyboardEvent) => {
      if (e.isComposing || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      const m = /^Digit([1-9])$/.exec(e.code)
      if (!m) return
      const panel = panelRef.current
      if (!panel) return
      const otherPanel = e.target instanceof Element ? e.target.closest(".mp-panel") : null
      if (otherPanel && otherPanel !== panel) return
      e.preventDefault()
      e.stopPropagation()
      altPickRef.current(Number(m[1]) - 1)
    }
    window.addEventListener("keydown", onAltDigit, true)
    return () => window.removeEventListener("keydown", onAltDigit, true)
  }, [open])

  // Above the phone keyboard the list is low. Only the list scrolls: scrollIntoView can move the page behind on an iPhone.
  const showManual = useCallback(() => {
    const body = bodyRef.current
    const box = manualBoxRef.current
    const field = manualRef.current
    if (!body || !box || !field) return
    const view = body.getBoundingClientRect()
    const block = box.getBoundingClientRect()
    body.scrollTop += block.height > body.clientHeight
      ? field.getBoundingClientRect().top - view.top
      : block.top + block.height / 2 - (view.top + view.height / 2)
  }, [])

  const showManualSoon = useCallback(() => {
    cancelAnimationFrame(manualFrameRef.current)
    manualFrameRef.current = requestAnimationFrame(showManual)
  }, [showManual])

  useEffect(() => () => cancelAnimationFrame(manualFrameRef.current), [])

  // The keyboard may open after the field got focus, and an error makes the block higher.
  useEffect(() => {
    if (!open || !phone || document.activeElement !== manualRef.current) return
    showManualSoon()
    return () => cancelAnimationFrame(manualFrameRef.current)
  }, [open, phone, vv?.height, manualErr, showManualSoon])

  const submitManual = () => {
    const trimmed = manualText.trim()
    if (!trimmed) return
    if (trimmed.length > 120 || !MODEL_SPEC_RE.test(trimmed)) {
      setManualErr("Write it as provider/model or provider/model:level (at most 120 characters).")
      return
    }
    setManualErr("")
    commit(trimmed)
  }

  const onRailKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const btns = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(".mp-rail-btn")]
      if (!btns.length) return
      const idx = btns.indexOf(document.activeElement as HTMLButtonElement)
      e.preventDefault()
      const nextIdx = idx < 0
        ? 0
        : (idx + (e.key === "ArrowDown" ? 1 : -1) + btns.length) % btns.length
      const nextBtn = btns[nextIdx]
      if (nextBtn) {
        const nextId = nextBtn.dataset.rail
        if (nextId) setRailFocus(nextId)
        nextBtn.focus()
      }
    } else if (e.key === "ArrowRight") {
      e.preventDefault()
      searchRef.current?.focus()
    }
  }

  const draftAvailable = !!draftModel && isThere(draftModel)
  const draftLimitText = draftModel ? limitNotice(draftModel.limit, now) : undefined
  const resolvedDraftLevel = draftModel ? nextLevelFor(draftModel, draftLevel) : undefined
  const draftValue = draftModel
    ? (resolvedDraftLevel ? `${draftModel.key}:${resolvedDraftLevel}` : draftModel.key)
    : ""
  const levelOnUse = once ? () => { if (draftValue) commit(draftValue) } : undefined
  const levelUseLabel = once ? (draftLimitText ? "Use anyway" : "Use") : undefined
  const showLevels = draftAvailable && (!phone || draftModel.levels.length > 0 || !!draftLimitText || !!levelOnUse)

  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === "ArrowDown") {
      if (!selectable.length) return
      e.preventDefault()
      const cur = safeActive >= 0 ? safeActive : 0
      setActive((cur + 1) % selectable.length)
    } else if (e.key === "ArrowUp") {
      if (!selectable.length) return
      e.preventDefault()
      const cur = safeActive >= 0 ? safeActive : 0
      setActive((cur - 1 + selectable.length) % selectable.length)
    } else if (e.key === "Home") {
      if (!selectable.length) return
      e.preventDefault()
      setActive(0)
    } else if (e.key === "End") {
      if (!selectable.length) return
      e.preventDefault()
      setActive(selectable.length - 1)
    } else if (e.key === "Enter") {
      if (activeModel) {
        e.preventDefault()
        pickModelRow(activeModel, true)
      }
    } else if ((e.key === "ArrowLeft" && !query && showRail) || (e.key === "Tab" && e.shiftKey && showRail)) {
      e.preventDefault()
      focusPressedRail()
    } else if (e.key === "ArrowRight") {
      const input = e.currentTarget
      const atEnd = input.selectionStart === input.value.length && input.selectionEnd === input.value.length
      if (!atEnd) return
      if (activeModel && activeModel.key !== draftKey) {
        const hasInteractiveLevels = activeModel.levels.length > 0 || (!!once && !!limitNotice(activeModel.limit, now))
        if (hasInteractiveLevels) {
          e.preventDefault()
          pickModelRow(activeModel, true)
        }
      } else if (showLevels) {
        e.preventDefault()
        if (phone) searchRef.current?.blur()
        requestAnimationFrame(focusSelectedLevel)
      }
    }
  }

  // Typing anywhere inside the panel (outside text inputs) jumps straight into search.
  const onPanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const m = /^Digit([1-9])$/.exec(e.code)
      if (m) {
        if (!e.defaultPrevented) {
          e.preventDefault()
          e.stopPropagation()
          e.nativeEvent.stopPropagation()
          altPickRef.current(Number(m[1]) - 1)
        }
        return
      }
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const target = e.target as HTMLElement | null
    if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA") return
    if (e.key.length === 1 && /\S/.test(e.key) && searchRef.current) {
      searchRef.current.focus()
    }
  }

  const displayText = !value
    ? (placeholder ?? "Choose a model")
    : isCustomTyped
      ? value
      : (label(value, cat.models) || value)

  const downServers = cat.servers.filter(s => !s.ok)
  const partialServers = cat.servers.filter(s => s.more > 0)
  const showMaker = searching || effectiveRail === HOME

  let optionIdx = 0
  const panelContent = <div
    ref={panelRef}
    id={panelId}
    className={`mp-panel${phone ? " mp-sheet" : " mp-popover"}`}
    role="dialog"
    data-search-focus={phone && editingSearch ? true : undefined}
    aria-modal={phone ? "true" : undefined}
    aria-label={ariaLabel}
    tabIndex={-1}
    style={!phone && pos ? { top: pos.top, bottom: pos.bottom, left: pos.left, width: pos.width, height: pos.height, maxHeight: pos.maxHeight } : undefined}
    onKeyDown={onPanelKeyDown}
  >
    {phone && <div className="mp-handle" aria-hidden="true"><span /></div>}
    <header className="mp-head">
      <div className="mp-search-wrap">
        <Icon name="search" size={16} />
        <input
          ref={searchRef}
          className="mp-search"
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          aria-label={`Search models for ${ariaLabel}`}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="Search models…"
          value={query}
          onFocus={() => { if (phone) setEditingSearch(true) }}
          onBlur={() => setEditingSearch(false)}
          onChange={e => { setQuery(e.target.value); setActive(0); if (bodyRef.current) bodyRef.current.scrollTop = 0 }}
          onKeyDown={onSearchKey}
        />
        {query && <button type="button" className="icon-button mp-clear" aria-label="Clear search" onClick={() => { setQuery(""); setActive(0); if (bodyRef.current) bodyRef.current.scrollTop = 0; searchRef.current?.focus() }}><Icon name="close" size={14} /></button>}
      </div>
      <button type="button" className="icon-button mp-close" aria-label="Close model selector" onClick={() => close(true)}>
        <Icon name="close" size={16} />
      </button>
    </header>

    <div
      className="mp-cols"
      data-rail={showRail ? "1" : undefined}
      data-levels={showLevels ? "1" : undefined}
    >
      {showRail && <div
        ref={railRef}
        className="mp-rail"
        role="toolbar"
        aria-label="Makers"
        aria-orientation="vertical"
        onKeyDown={onRailKeyDown}
      >
        <span ref={railBarRef} className="mp-rail-bar" aria-hidden="true" />
        {railEntries.map(entry => {
          const pressed = effectiveRail === entry.id
          return <button
            key={entry.id}
            type="button"
            className="mp-rail-btn"
            data-rail={entry.id}
            aria-pressed={pressed}
            aria-label={entry.title}
            title={entry.title}
            data-off={entry.off || undefined}
            tabIndex={entry.id === railTabStop ? 0 : -1}
            onClick={() => selectRail(entry.id)}
          >
            {entry.id === HOME
              ? <Icon name="live" size={16} />
              : <span className="mp-mark">{entry.mark}</span>}
          </button>
        })}
      </div>}

      <div ref={bodyRef} className="mp-body">
        {notes && notes.length > 0 && <div className="mp-place-notes">
          {notes.map((n, i) => <p key={i} className="mp-note mp-place-note">{n}</p>)}
        </div>}

        {isCustomTyped && !searching && <div className="mp-typed-current" data-custom="">
          <div className="mp-typed-top">
            <code className="mp-typed-value">{value}</code>
            <span className="mp-tag">Typed by you</span>
          </div>
          {currentLimitText && <p className="mp-limit">{currentLimitText}</p>}
        </div>}

        {cat.loading && cat.models.length === 0 && <p className="mp-status" role="status">Reading models from the servers…</p>}
        {cat.error && <p className="mp-note mp-error" role="alert">{cat.error}</p>}

        {!cat.loading && cat.models.length === 0 && !cat.error && (
          <p className="mp-status">No models read from the servers yet. You can type one below or read the list again.</p>
        )}

        {cat.models.length > 0 && visibleGroups.length === 0 && (
          searching
            ? <p className="mp-status" role="status">No models match “{trimmedQuery}”.</p>
            : effectiveRail === HOME
              ? <p className="mp-status">No favourites yet. Tap the star beside a model.</p>
              : <p className="mp-status">No models in this group.</p>
        )}

        {visibleGroups.length > 0 && <div id={listboxId} className="mp-list" role="listbox" aria-label={`Models for ${ariaLabel}`}>
          {visibleGroups.map(g => {
            const groupLabelId = g.title ? `${optBaseId}-g-${g.id}` : undefined
            return <div
              key={g.id}
              className="mp-group"
              role="group"
              aria-labelledby={groupLabelId}
              data-unavailable={g.unavailable || undefined}
            >
              {g.title && <div id={groupLabelId} className="mp-group-head" role="presentation">{g.title}</div>}
              {g.items.map(m => {
                const can = !g.unavailable && isThere(m)
                const idx = can ? optionIdx++ : -1
                const optId = idx >= 0 ? `${optBaseId}-${idx}` : undefined
                const isAct = can && idx === safeActive
                const isDraft = m.key === draftKey
                const isCurrent = m.key === valueParts.key
                const provider = providers?.get(m.key)
                const rowName = provider ? `${m.name} ${provider}` : m.name
                const gf = goodFor(m)
                const st = stats[m.key]
                const hl = historyLine(st)
                const srvText = can ? formatServers(m.servers) : ""
                const whyText = can ? "" : unavailableWhy(m.servers)
                const lim = can ? limitNotice(m.limit, now) : undefined
                const histOpen = historyKey === m.key

                return <div key={m.key} className="mp-item">
                  <div
                    id={optId}
                    className="mp-row"
                    role="option"
                    aria-label={provider ? rowName : undefined}
                    aria-selected={isDraft}
                    aria-disabled={!can || undefined}
                    data-active={isAct || undefined}
                    data-selected={isDraft || undefined}
                    data-current={isCurrent || undefined}
                    data-disabled={!can || undefined}
                    data-limited={lim ? "1" : undefined}
                    // Keep the tapped result in place until click, when pickModelRow dismisses search.
                    onMouseDown={e => {
                      if (phone && editingSearch && can && !(e.target as Element).closest("button")) e.preventDefault()
                    }}
                    onMouseMove={() => { if (can && idx >= 0 && active !== idx) setActive(idx) }}
                    onClick={() => {
                      if (!can) return
                      if (idx >= 0) setActive(idx)
                      pickModelRow(m)
                    }}
                  >
                    {showMaker && <span className="mp-mark" aria-hidden="true" title={m.maker}>{markOf(m.maker)}</span>}
                    <div className="mp-row-main">
                      <div className="mp-row-head">
                        <b className="mp-name">{m.name}</b>
                        {isDraft && <span className="mp-check" aria-hidden="true" />}
                        {showMaker && <span className="mp-maker">{m.maker}</span>}
                        {m.sound?.way === "sound" && <span className="mp-sound-mark">Hears sound</span>}
                      </div>
                      {provider && <span className="mp-provider">{provider}</span>}
                      {gf && <p className="mp-good">{gf}</p>}
                      {can
                        ? (lim && <span className="mp-limit">{lim}</span>)
                        : (whyText && <span className="mp-why">{whyText}</span>)}
                    </div>
                    <div className="mp-row-actions" onClick={e => e.stopPropagation()}>
                      <Button feelKind={false}
                        type="button"
                        className="quiet mp-hist-btn"
                        aria-expanded={histOpen}
                        aria-label={`Details for ${rowName}`}
                        onClick={e => { e.stopPropagation(); setHistoryKey(k => k === m.key ? undefined : m.key) }}
                      >
                        Details
                      </Button>
                      {can && cat.refresh && <button
                        type="button"
                        className="icon-button mp-star"
                        aria-pressed={m.star}
                        aria-label={m.star ? `Remove ${rowName} from favourites` : `Add ${rowName} to favourites`}
                        onClick={e => { e.stopPropagation(); order("model.star", { model: m.key, on: !m.star }) }}
                      >
                        <Icon name="live" size={16} className="mp-star-icon" />
                      </button>}
                      {can && idx >= 0 && idx < 9 && <kbd className="mp-kbd" aria-hidden="true">{idx + 1}</kbd>}
                    </div>
                  </div>
                  {histOpen && <div className="mp-hist-box" role="region" aria-label={`Details for ${rowName}`}>
                    {gf && <p className="mp-hist-good">{gf}</p>}
                    {recent ? <RecentDetails report={recent} model={m.key} /> : <>
                    {hl && <p className="mp-hist-line">{hl}</p>}
                    {st && st.enough ? <dl className="mp-hist-grid">
                      <div><dt>Tasks</dt><dd>{st.tasks}</dd></div>
                      <div><dt>Passed at the first try</dt><dd>{st.firstTry} of {st.tasks}</dd></div>
                      <div><dt>Typical time</dt><dd>{formatDuration(st.medianMinutes)}</dd></div>
                    </dl> : <p className="dim">Not enough tasks yet.{st && st.tasks > 0 ? ` (${st.tasks} of ${MIN_TASKS} finished tasks so far.)` : ""}</p>}
                    </>}
                    {can && srvText && <p className="mp-srv">{srvText}</p>}
                    {m.sound && <div className="mp-sound-row">
                      <p className="mp-sound-line">{formatModelSoundLine(m.sound)}</p>
                      {can && cat.refresh && <Button feelKind={false}
                        type="button"
                        className="quiet mp-sound-retry"
                        disabled={!!hearingBusy[m.key] && (m.sound.at ?? 0) <= hearingBusy[m.key]!}
                        onClick={e => {
                          e.stopPropagation()
                          if (order("model.hear", { model: m.key })) {
                            setHearingBusy(prev => ({ ...prev, [m.key]: Date.now() }))
                          }
                        }}
                      >
                        {hearingBusy[m.key] && (m.sound.at ?? 0) <= hearingBusy[m.key]! ? "Trying…" : "Try again"}
                      </Button>}
                    </div>}
                  </div>}
                </div>
              })}
            </div>
          })}
        </div>}

        <div className="mp-another">
          <Button feelKind={false}
            type="button"
            className="quiet mp-another-toggle"
            aria-expanded={manualOpen}
            onClick={() => {
              setManualOpen(o => {
                const next = !o
                if (next) requestAnimationFrame(() => manualRef.current?.focus())
                return next
              })
            }}
          >
            Another one
          </Button>
          {manualOpen && <div ref={manualBoxRef} className="mp-manual">
            <div className="joined">
              <input
                ref={manualRef}
                type="text"
                className="mp-manual-input"
                maxLength={120}
                spellCheck={false}
                autoCapitalize="none"
                autoComplete="off"
                placeholder="provider/model:level"
                aria-label="Type a model as provider/model:level"
                value={manualText}
                onChange={e => { setManualText(e.target.value); if (manualErr) setManualErr("") }}
                onFocus={showManualSoon}
                onKeyDown={e => { if (e.nativeEvent.isComposing) return; if (e.key === "Enter") { e.preventDefault(); submitManual() } }}
              />
              {/* A tap must not take focus from the field: the layout would shift before the click. */}
              <Button feelKind={false} type="button" onMouseDown={e => e.preventDefault()} onClick={submitManual} disabled={!manualText.trim()}>Use</Button>
            </div>
            {manualErr && <p className="why" role="alert">{manualErr}</p>}
          </div>}
        </div>

        {allowNone && value && <div className="mp-none">
          <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => commit("")}>{clearLabel ?? "Clear choice"}</Button>
        </div>}

        {(downServers.length > 0 || partialServers.length > 0) && <div className="mp-server-notes">
          {downServers.map(s => <p key={`down-${s.id}`} className="mp-note">
            Server {s.id} did not answer{s.why && !/did not answer/i.test(s.why) ? ` (${s.why.toLowerCase()})` : ""}.
          </p>)}
          {partialServers.map(s => <p key={`more-${s.id}`} className="mp-note dim">
            {s.id} left out {s.more} more {s.more === 1 ? "model" : "models"} — use “Another one” to type one.
          </p>)}
        </div>}
      </div>

      {showLevels && draftModel && <LevelColumn
        model={draftModel}
        provider={phone && draftLimitText ? providers?.get(draftModel.key) : undefined}
        level={resolvedDraftLevel}
        tier={tier}
        limitText={draftLimitText}
        useLabel={levelUseLabel}
        onUse={levelOnUse}
        onPick={pickLevel}
        onBack={() => searchRef.current?.focus()}
      />}
    </div>

    <footer className="mp-foot">
      <TeachLink project={project} />
      <small className="mp-read-at">
        {cat.refreshing ? "Reading the list…" : cat.at > 0 ? `Last read ${short(cat.at)}` : "Not read yet"}
      </small>
      {cat.refresh && <Button feelKind={false} type="button" className="quiet mp-refresh" disabled={cat.refreshing} onClick={() => void cat.refresh?.()}>
        <Icon name="refresh" size={14} />
        Read the list again
      </Button>}
    </footer>
  </div>

  const overlay = open
    ? (phone
      ? <div
        className="mp-backdrop"
        style={vv ? { ["--mp-vh" as string]: `${vv.height}px`, ["--mp-vt" as string]: `${vv.top}px` } : undefined}
        onClick={e => { if (e.target === e.currentTarget) close(true) }}
      >
        {panelContent}
      </div>
      : panelContent)
    : null

  return <>
    <button
      ref={triggerRef}
      type="button"
      className={`mp-trigger${small ? " mp-small" : ""}${className ? ` ${className}` : ""}`}
      aria-label={value ? `${ariaLabel}: ${displayText}` : ariaLabel}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={open ? panelId : undefined}
      data-empty={!value || undefined}
      data-limited={!hideTriggerLimit && currentLimitText ? "1" : undefined}
      data-custom={isCustomTyped || undefined}
      disabled={disabled}
      onClick={() => open ? close(true) : openPicker()}
    >
      <span className="mp-trigger-text">
        <span className="mp-trigger-val">{displayText}</span>
        {isCustomTyped && <span className="mp-tag">Typed by you</span>}
        {!hideTriggerLimit && currentLimitText && <span className="mp-trigger-limit" title={currentLimitText}>At its limit</span>}
      </span>
      <Icon name="down" size={small ? 14 : 15} />
    </button>
    {overlay && (typeof document !== "undefined" ? createPortal(overlay, document.body) : overlay)}
  </>
}

function RecentDetails({ report, model }: { report: ModelReport; model: string }) {
  const row = report.rows.find(r => r.model === model)
  return <>
    <p className="dim">{report.questCount} recent delivered quests (up to 50)</p>
    {row && row.started >= MIN_TASKS
      ? <p className="mp-hist-line">In this workspace {row.firstTry} of {row.started} tasks passed at the first try when this model started them.</p>
      : <p className="dim">Not enough tasks yet. ({row?.started ?? 0} of {MIN_TASKS} starts.)</p>}
    {row && <dl className="mp-hist-grid mp-recent">
      <div><dt>Tasks started</dt><dd>{row.started}</dd></div>
      <div><dt>Passed at the first try</dt><dd>{row.firstTry} of {row.started}</dd></div>
      <div><dt>Average per timed attempt</dt><dd>{row.timedAttempts
        ? formatDuration(row.measuredMs / row.timedAttempts / 60_000) : "Unavailable"}</dd></div>
    </dl>}
  </>
}
