/** Shared model catalog hook and store, kept free of picker UI and CSS so callers like voice-message stay light. */
import { useEffect, useMemo, useSyncExternalStore } from "react"
import { modelChoices, type Model, type ModelList, type ModelServer, type ServerCatalog } from "../model-list.ts"
import { splitModel } from "../model-words.ts"
import type { Settings } from "../types.ts"
import { liveSnapshot, onLive } from "./live.ts"
import { fetchTimeoutMs } from "./rtt.ts"

function timeoutSignal(baseMs: number): { signal: AbortSignal; done: () => void } {
  const ms = fetchTimeoutMs(baseMs)
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return { signal: AbortSignal.timeout(ms), done: () => {} }
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ms)
  return { signal: ac.signal, done: () => clearTimeout(timer) }
}

const STALE_MS = 10 * 60_000
const CHECK_MS = 60_000
const RECOVERY_DELAYS_MS = [1_500, 2_500, 4_000, 6_000, 8_000, 10_000, 15_000]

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
  const t = timeoutSignal(15_000)
  try {
    const res = await fetch("/models", { credentials: "same-origin", signal: t.signal })
    if (!res.ok) return undefined
    return await res.json() as ModelList
  } finally {
    t.done()
  }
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

export async function loadModels(): Promise<void> {
  if (typeof window === "undefined" || typeof fetch === "undefined") return
  if (inflight) return inflight
  const run = (async () => {
    setStore({ loading: !store.list, error: "" })
    const t = timeoutSignal(15_000)
    try {
      const res = await fetch("/models", { credentials: "same-origin", signal: t.signal })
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
    } finally {
      t.done()
    }
  })().finally(() => { inflight = undefined })
  inflight = run
  return run
}

/** Retries fetching the model catalog when an owner opens the picker after an error or stale read. */
export function reloadModelsIfStale(): void {
  if (ownerNow && (store.error || (store.fetchedAt > 0 && Date.now() - store.fetchedAt >= STALE_MS))) {
    void loadModels()
  }
}

async function refreshModelsNow(): Promise<void> {
  if (typeof window === "undefined" || typeof fetch === "undefined") return
  if (refreshInflight) return refreshInflight
  cancelRecovery()
  const prevAt = store.list?.at ?? 0
  const run = (async () => {
    setStore({ refreshing: true, error: "" })
    let status = 0
    const t = timeoutSignal(30_000)
    try {
      const res = await fetch("/models/refresh", { method: "POST", credentials: "same-origin", signal: t.signal })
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
    } finally {
      t.done()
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

// --- Pure helpers for limits and catalog merging ---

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
  const models: CatalogModel[] = modelChoices(list.models ?? []).map(m => ({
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
