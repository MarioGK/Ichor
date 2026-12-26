/** Shared model catalog hook and reusable searchable model selector (popover on desktop, bottom sheet on phone). */
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { MODEL_SPEC_RE, type Model, type ModelList, type ModelServer, type ModelSound, type ServerCatalog } from "../model-list.ts"
import { historyLine, MIN_TASKS, modelHistory, type ModelStats } from "../model-history.ts"
import { familyOf, goodFor, isThere, label, levelWords, splitModel } from "../model-words.ts"
import type { Settings, Tier } from "../types.ts"
import { holds, order, useAllTasks, useLive } from "./live.ts"
import "./models.css"
import { clock, Icon, short } from "./ui.tsx"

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

/** Shared model list with live stars and limits. A guest never fetches; only the owner reads the servers again or sets stars. */
export function useModels(): ModelsHook {
  const snap = useSyncExternalStore(subscribeStore, () => store, () => INITIAL_STORE)
  const live = useLive()
  const sees = live.seen && !!live.me && live.me.role !== "guest" && live.state !== "locked" && live.state !== "nogod"

  useEffect(() => {
    ownerNow = sees
    if (!sees) return
    const reconnected = lastHello > 0 && live.hellos > lastHello
    lastHello = live.hellos
    const stale = snap.fetchedAt === 0 || Date.now() - snap.fetchedAt >= STALE_MS
    if (reconnected || stale) void loadModels()
  }, [sees, live.hellos, snap.fetchedAt])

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
    const first = limit.partial[0]!
    if (first.until <= now) return undefined
    const names = joinWords(limit.partial.map(s => s.id))
    const base = formatUntil(first.until, now).replace(/^At its limit /, "")
    return `At its limit on ${names} ${base}`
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
  className?: string
  catalog?: ModelsHook
  history?: Record<string, ModelStats>
  now?: number
  /** Optional open state override for static rendering tests. */
  defaultOpen?: boolean
}

let sheetCounter = 0

type DesktopPos = { top?: number; bottom?: number; left: number; width: number; maxHeight: number }

function isPhoneViewport(): boolean {
  return typeof window !== "undefined" && window.innerWidth <= PHONE_MAX
}

function computeDesktopPos(btn: HTMLElement | null): DesktopPos | undefined {
  if (!btn || typeof window === "undefined") return undefined
  const rect = btn.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.min(460, vw - 16)
  const left = Math.max(8, Math.min(rect.left, vw - width - 8))
  const below = vh - rect.bottom - 14
  const above = rect.top - 14
  if (below >= 340) {
    const top = Math.max(8, Math.round(rect.bottom + 6))
    const avail = Math.max(0, vh - top - 8)
    return { top, left: Math.round(left), width: Math.round(width), maxHeight: Math.min(560, avail) }
  }
  if (above >= 340) {
    const bottom = Math.max(8, Math.round(vh - rect.top + 6))
    const avail = Math.max(0, vh - bottom - 8)
    return { bottom, left: Math.round(left), width: Math.round(width), maxHeight: Math.min(560, avail) }
  }
  // A low window: neither side has room, so the panel lies over the button and uses the window.
  return { top: 8, left: Math.round(left), width: Math.round(width), maxHeight: Math.min(560, Math.max(0, vh - 16)) }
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
  className,
  catalog,
  history: historyOverride,
  now,
  defaultOpen,
}: ModelPickProps) {
  const fetched = useModels()
  const cat = catalog ?? fetched
  const live = useLive()
  const allTasks = useAllTasks()
  const settings = live.settings.find(s => s.id === "main")

  const [open, setOpen] = useState(!!defaultOpen)
  const [phone, setPhone] = useState(isPhoneViewport)
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  const [draftKey, setDraftKey] = useState(() => splitModel(value).key)
  const [draftLevel, setDraftLevel] = useState<string | undefined>(() => splitModel(value).level)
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
  const levelBtnRef = useRef<HTMLButtonElement>(null)
  const sheetTokenRef = useRef<string | undefined>(undefined)

  const panelId = useId()
  const listboxId = useId()
  const optBaseId = useId()

  const valueParts = useMemo(() => splitModel(value), [value])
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
  const stats = useMemo(
    () => historyOverride ?? (open ? modelHistory(live.quest, allTasks, project) : {}),
    [historyOverride, open, live.quest, allTasks, project],
  )

  const inUseValues = useMemo(() => {
    const out: string[] = []
    if (value) out.push(value)
    if (first) for (const v of first) if (v) out.push(v)
    return out
  }, [value, first])

  const groups = useMemo(
    () => groupModels(cat.models, query, inUseValues, firstTitle),
    [cat.models, query, inUseValues, firstTitle],
  )

  const selectable = useMemo(
    () => groups.filter(g => !g.unavailable).flatMap(g => g.items),
    [groups],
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
      triggerRef.current.focus()
    }
  }, [])

  const openPicker = () => {
    if (disabled) return
    if (!catalog && ownerNow && (store.error || (store.fetchedAt > 0 && Date.now() - store.fetchedAt >= STALE_MS))) {
      void loadModels()
    }
    const p = isPhoneViewport()
    setPhone(p)
    setPos(p ? undefined : computeDesktopPos(triggerRef.current))
    setQuery("")
    setHistoryKey(undefined)
    setManualErr("")
    const parts = splitModel(value)
    setDraftKey(parts.key)
    setDraftLevel(parts.level)
    const noCatalog = cat.models.length === 0
    const custom = !!value && cat.models.length > 0 && !cat.models.some(m => m.key === parts.key)
    setManualOpen(noCatalog || custom)
    setManualText(custom || noCatalog ? value : "")
    setActive(0)
    setOpen(true)
  }

  // Keep draft aligned if catalog finishes loading while open.
  useEffect(() => {
    if (!open) return
    if (cat.models.length === 0 && !cat.loading) setManualOpen(true)
  }, [open, cat.models.length, cat.loading])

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
  useEffect(() => {
    if (!open || typeof window === "undefined") return
    const raf = requestAnimationFrame(() => {
      if (phone) {
        panelRef.current?.focus()
      } else if (cat.models.length === 0 && manualRef.current) {
        manualRef.current.focus()
      } else {
        searchRef.current?.focus()
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [open, phone, cat.models.length])

  // Escape & outside-click handling while open.
  useEffect(() => {
    if (!open || typeof window === "undefined") return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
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
    document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" })
  }, [open, activeOptionId])

  const commit = (next: string) => {
    onPick(next)
    close(true)
  }

  const pickModelRow = (m: CatalogModel, viaKeyboard = false) => {
    if (!isThere(m)) return
    const isLimited = !!limitNotice(m.limit, now)
    const nextLvl = nextLevelFor(m, draftLevel ?? valueParts.level)
    if (!m.levels.length && !isLimited) {
      commit(m.key)
      return
    }
    if (draftKey === m.key && !viaKeyboard && !m.levels.length) {
      commit(m.key)
      return
    }
    setDraftKey(m.key)
    setDraftLevel(nextLvl)
    if (viaKeyboard) {
      requestAnimationFrame(() => levelBtnRef.current?.focus())
    }
  }

  const pickLevelBtn = (lv: string) => {
    if (!draftModel) return
    setDraftLevel(lv)
    commit(`${draftModel.key}:${lv}`)
  }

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

  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      if (!selectable.length) return
      e.preventDefault()
      setActive(i => (i + 1) % selectable.length)
    } else if (e.key === "ArrowUp") {
      if (!selectable.length) return
      e.preventDefault()
      setActive(i => (i - 1 + selectable.length) % selectable.length)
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
    }
  }

  // Typing anywhere inside the panel (outside text inputs) jumps straight into search.
  const onPanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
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
  const draftLimitText = draftModel ? limitNotice(draftModel.limit, now) : undefined
  const draftValue = draftModel
    ? (draftModel.levels.length && draftLevel ? `${draftModel.key}:${draftLevel}` : draftModel.key)
    : ""

  let optionIdx = 0
  const panelContent = <div
    ref={panelRef}
    id={panelId}
    className={`mp-panel${phone ? " mp-sheet" : " mp-popover"}`}
    role="dialog"
    aria-modal={phone ? "true" : undefined}
    aria-label={ariaLabel}
    tabIndex={-1}
    style={!phone && pos ? { top: pos.top, bottom: pos.bottom, left: pos.left, width: pos.width, maxHeight: pos.maxHeight } : undefined}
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
          onChange={e => { setQuery(e.target.value); setActive(0) }}
          onKeyDown={onSearchKey}
        />
        {query && <button type="button" className="icon-button mp-clear" aria-label="Clear search" onClick={() => { setQuery(""); setActive(0); searchRef.current?.focus() }}><Icon name="close" size={14} /></button>}
      </div>
      <button type="button" className="quiet mp-close" aria-label="Close model selector" onClick={() => close(true)}>Close</button>
    </header>

    <div className="mp-body">
      {notes && notes.length > 0 && <div className="mp-place-notes">
        {notes.map((n, i) => <p key={i} className="mp-note mp-place-note">{n}</p>)}
      </div>}

      {isCustomTyped && !query.trim() && <div className="mp-typed-current" data-custom="">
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

      {cat.models.length > 0 && groups.length === 0 && (
        <p className="mp-status" role="status">No models match “{query.trim()}”.</p>
      )}

      {groups.length > 0 && <div id={listboxId} className="mp-list" role="listbox" aria-label={`Models for ${ariaLabel}`}>
        {groups.map(g => {
          const groupLabelId = `${optBaseId}-g-${g.id}`
          return <div key={g.id} className="mp-group" role="group" aria-labelledby={groupLabelId} data-unavailable={g.unavailable || undefined}>
            <div id={groupLabelId} className="mp-group-head" role="presentation">{g.title}</div>
            {g.items.map(m => {
              const can = !g.unavailable && isThere(m)
              const idx = can ? optionIdx++ : -1
              const optId = idx >= 0 ? `${optBaseId}-${idx}` : undefined
              const isAct = can && idx === safeActive
              const isDraft = m.key === draftKey
              const isCurrent = m.key === valueParts.key
              const gf = goodFor(m)
              const st = stats[m.key]
              const hl = historyLine(st)
              const srvText = can ? formatServers(m.servers) : unavailableWhy(m.servers)
              const lim = can ? limitNotice(m.limit, now) : undefined
              const histOpen = historyKey === m.key

              return <div key={m.key} className="mp-item">
                <div
                  id={optId}
                  className="mp-row"
                  role="option"
                  aria-selected={isDraft || isCurrent}
                  aria-disabled={!can || undefined}
                  data-active={isAct || undefined}
                  data-selected={isDraft || undefined}
                  data-current={isCurrent || undefined}
                  data-disabled={!can || undefined}
                  data-limited={lim ? "1" : undefined}
                  onMouseMove={() => { if (can && idx >= 0 && active !== idx) setActive(idx) }}
                  onClick={() => { if (can) pickModelRow(m, false) }}
                >
                  <div className="mp-row-main">
                    <div className="mp-row-head">
                      <b className="mp-name">{m.name}</b>
                      <span className="mp-maker">{m.maker}</span>
                      {m.sound?.way === "sound" && <span className="mp-sound-mark">Hears sound</span>}
                    </div>
                    {gf && <p className="mp-good">{gf}</p>}
                    {hl && <p className="mp-hist-line">{hl}</p>}
                    <div className="mp-meta">
                      {srvText && <span className={can ? "mp-srv" : "mp-why"}>{srvText}</span>}
                      {lim && <span className="mp-limit">{lim}</span>}
                    </div>
                  </div>
                  <div className="mp-row-actions" onClick={e => e.stopPropagation()}>
                    <button
                      type="button"
                      className="quiet mp-hist-btn"
                      aria-expanded={histOpen}
                      aria-label={`History for ${m.name}`}
                      onClick={e => { e.stopPropagation(); setHistoryKey(k => k === m.key ? undefined : m.key) }}
                    >
                      History
                    </button>
                    {can && cat.refresh && <button
                      type="button"
                      className="icon-button mp-star"
                      aria-pressed={m.star}
                      aria-label={m.star ? `Remove ${m.name} from favourites` : `Add ${m.name} to favourites`}
                      onClick={e => { e.stopPropagation(); order("model.star", { model: m.key, on: !m.star }) }}
                    >
                      <Icon name="live" size={16} className="mp-star-icon" />
                    </button>}
                  </div>
                </div>
                {histOpen && <div className="mp-hist-box" role="region" aria-label={`Workspace history for ${m.name}`}>
                  {st && st.enough ? <dl className="mp-hist-grid">
                    <div><dt>Tasks</dt><dd>{st.tasks}</dd></div>
                    <div><dt>Passed at the first try</dt><dd>{st.firstTry} of {st.tasks}</dd></div>
                    <div><dt>Typical time</dt><dd>{formatDuration(st.medianMinutes)}</dd></div>
                  </dl> : <p className="dim">Not enough tasks yet.{st && st.tasks > 0 ? ` (${st.tasks} of ${MIN_TASKS} finished tasks so far.)` : ""}</p>}
                  {m.sound && <div className="mp-sound-row">
                    <p className="mp-sound-line">{formatModelSoundLine(m.sound)}</p>
                    {can && cat.refresh && <button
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
                    </button>}
                  </div>}
                </div>}
              </div>
            })}
          </div>
        })}
      </div>}

      <div className="mp-another">
        <button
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
        </button>
        {manualOpen && <div className="mp-manual">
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
              onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); submitManual() } }}
            />
            <button type="button" onClick={submitManual} disabled={!manualText.trim()}>Use</button>
          </div>
          {manualErr && <p className="why" role="alert">{manualErr}</p>}
        </div>}
      </div>

      {allowNone && value && <div className="mp-none">
        <button type="button" className="quiet" onClick={() => commit("")}>{clearLabel ?? "Clear choice"}</button>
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

    {draftModel && isThere(draftModel) && (draftModel.levels.length > 0 || draftLimitText) && <div className="mp-levels" data-tier={tier}>
      <div className="mp-levels-head">
        <div>
          <b>{draftModel.name}</b>
          {draftModel.levels.length > 0 && <small>How hard it thinks</small>}
        </div>
        {draftModel.levels.length > 0 && draftValue && draftValue !== value && (
          <button type="button" className="go mp-use-btn" onClick={() => commit(draftValue)}>Use</button>
        )}
      </div>
      {draftLimitText && <p className="mp-limit">{draftLimitText}. You can still choose it.</p>}
      {draftModel.levels.length > 0 && <div
        className="mp-level-btns"
        role="group"
        aria-label={`Thinking level for ${draftModel.name}`}
        onKeyDown={e => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
          const btns = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")]
          const idx = btns.indexOf(document.activeElement as HTMLButtonElement)
          if (idx < 0 || !btns.length) return
          e.preventDefault()
          const next = btns[(idx + (e.key === "ArrowRight" ? 1 : -1) + btns.length) % btns.length]
          next?.focus()
        }}
      >
        {draftModel.levels.map(lv => {
          const isDef = draftModel.level === lv
          const isSel = (draftLevel ?? draftModel.level) === lv
          return <button
            key={lv}
            ref={isSel ? levelBtnRef : undefined}
            type="button"
            className="mp-level-btn"
            aria-pressed={isSel}
            data-default={isDef || undefined}
            onClick={() => pickLevelBtn(lv)}
          >
            <span>{levelWords(lv)}</span>
            {isDef && <small>default</small>}
          </button>
        })}
      </div>}
      {draftLimitText && !draftModel.levels.length && <div className="orders">
        <button ref={levelBtnRef} type="button" className="go" onClick={() => commit(draftValue)}>Use anyway</button>
      </div>}
    </div>}

    <footer className="mp-foot">
      <small className="mp-read-at">
        {cat.refreshing ? "Reading the list…" : cat.at > 0 ? `Last read ${short(cat.at)}` : "Not read yet"}
      </small>
      {cat.refresh && <button type="button" className="quiet mp-refresh" disabled={cat.refreshing} onClick={() => void cat.refresh?.()}>
        <Icon name="refresh" size={14} />
        Read the list again
      </button>}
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
