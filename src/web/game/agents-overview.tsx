/**
 * Live read-only Agents overview dashboard for the global owner.
 * Consumes GET /agents/overview/current, resolves permitted labels from live state,
 * and keeps filters, focus and scroll position intact across coalesced refreshes.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import type { AgentOverview } from "../../agents/overview.ts"
import { isOwner } from "../../rights.ts"
import type { AgentRun, Quest, Run, Server, Task } from "../../types.ts"
import { Icon } from "../icons.tsx"
import { useLiveStore, useShallow } from "../live.ts"
import { go } from "../ui.tsx"
import {
  DEFAULT_FILTERS,
  roleLabel,
  stateLabel,
  summarizeOverview,
  UNKNOWN_KEY,
  WINDOW_CONFIG,
  type OverviewFilters,
  type OverviewState,
  type OverviewWindow,
} from "./agents-overview-model.ts"
import { Activity } from "./agents-overview-activity.tsx"
import { Analytics } from "./agents-overview-analytics.tsx"
import { modelLabel, searchActivity, totalLabel } from "./agents-overview-work.ts"
import { Button, Empty, Field, Skeleton, Tabs, useSlowClock } from "./kit.tsx"
import agentsCss from "./agents-overview.css" with { type: "text" }

export { summarizeOverview }
export type {
  DistributionItem,
  FailureCause,
  OverviewBucket,
  OverviewCoverage,
  OverviewFilters,
  OverviewRow,
  OverviewRowView,
  OverviewServer,
  OverviewState,
  OverviewSummary,
  OverviewUsage,
  OverviewWindow,
  ServerReading,
  ServerReadingStatus,
  StatusCounts,
  UsageTotal,
} from "./agents-overview-model.ts"

const REFRESH_COALESCE_MS = 400
const MIN_REFRESH_INTERVAL_MS = 1_000
const POLL_INTERVAL_MS = 30_000
const WINDOW_ORDER: readonly OverviewWindow[] = ["1h", "6h", "24h", "7d"]

const sameRun = (a: Run | undefined, b: Run | undefined) =>
  a === b || (!!a && !!b && a.thread === b.thread && a.server === b.server && a.model === b.model && a.started === b.started && a.ended === b.ended)

/** True only when task fields consumed by GET /agents/overview/current changed. */
export function tasksAffectOverview(prev: readonly Task[], next: readonly Task[]): boolean {
  if (prev === next) return false
  if (prev.length !== next.length) return true
  const sameTask = (a: Task, b: Task) =>
    a === b || (
      a.id === b.id && a.quest === b.quest && a.n === b.n && a.role === b.role && a.state === b.state &&
      sameRun(a.run, b.run) && sameRun(a.check, b.check)
    )
  let ordered = true
  for (let i = 0; i < prev.length; i++) {
    if (prev[i]!.id !== next[i]!.id) { ordered = false; break }
    if (!sameTask(prev[i]!, next[i]!)) return true
  }
  if (ordered) return false
  const prevById = new Map(prev.map(t => [t.id, t]))
  for (const t of next) {
    const p = prevById.get(t.id)
    if (!p || !sameTask(p, t)) return true
  }
  return false
}

const sameAgent = (a: AgentRun, b: AgentRun) =>
  a === b || (
    a.thread === b.thread && a.role === b.role && a.n === b.n && a.state === b.state &&
    a.server === b.server && a.model === b.model && a.started === b.started && a.ended === b.ended
  )

const sameAgents = (a: readonly AgentRun[] | undefined, b: readonly AgentRun[] | undefined) => {
  if (a === b) return true
  const la = a?.length ?? 0, lb = b?.length ?? 0
  if (la !== lb) return false
  for (let i = 0; i < la; i++) if (!sameAgent(a![i]!, b![i]!)) return false
  return true
}

const sameQuestEvents = (a: Quest["events"], b: Quest["events"]) => {
  if (a === b) return true
  const relevant = (list: Quest["events"]) => (list ?? []).filter(e => e.what === "lost" || e.what === "again")
  const ra = relevant(a), rb = relevant(b)
  if (ra.length !== rb.length) return false
  for (let i = 0; i < ra.length; i++) {
    const ea = ra[i]!, eb = rb[i]!
    if (ea.at !== eb.at || ea.what !== eb.what || ea.who !== eb.who || ea.n !== eb.n || ea.cause !== eb.cause || ea.server !== eb.server || ea.model !== eb.model) return false
  }
  return true
}

/** True only when quest fields consumed by GET /agents/overview/current changed. */
export function questsAffectOverview(prev: readonly Quest[], next: readonly Quest[]): boolean {
  if (prev === next) return false
  if (prev.length !== next.length) return true
  const sameQuest = (a: Quest, b: Quest) =>
    a === b || (
      a.id === b.id && a.project === b.project && a.state === b.state &&
      a.at === b.at && a.ended === b.ended && a.round === b.round &&
      a.wait?.at === b.wait?.at &&
      sameRun(a.leader, b.leader) && sameRun(a.judge, b.judge) && sameRun(a.short?.by, b.short?.by) &&
      sameAgents(a.agents, b.agents) && sameQuestEvents(a.events, b.events)
    )
  let ordered = true
  for (let i = 0; i < prev.length; i++) {
    if (prev[i]!.id !== next[i]!.id) { ordered = false; break }
    if (!sameQuest(prev[i]!, next[i]!)) return true
  }
  if (ordered) return false
  const prevById = new Map(prev.map(q => [q.id, q]))
  for (const q of next) {
    const p = prevById.get(q.id)
    if (!p || !sameQuest(p, q)) return true
  }
  return false
}

/** True only when server fields consumed by GET /agents/overview/current changed. */
export function serversAffectOverview(prev: readonly Server[], next: readonly Server[]): boolean {
  if (prev === next) return false
  if (prev.length !== next.length) return true
  const sameServer = (a: Server, b: Server) =>
    a === b || (
      a.id === b.id && a.on === b.on &&
      a.rented?.state === b.rented?.state && a.rented?.project === b.rented?.project &&
      a.load?.at === b.load?.at && a.load?.online === b.load?.online &&
      a.load?.load1 === b.load?.load1 && a.load?.freeGb === b.load?.freeGb && a.load?.totalGb === b.load?.totalGb
    )
  let ordered = true
  for (let i = 0; i < prev.length; i++) {
    if (prev[i]!.id !== next[i]!.id) { ordered = false; break }
    if (!sameServer(prev[i]!, next[i]!)) return true
  }
  if (ordered) return false
  const prevById = new Map(prev.map(s => [s.id, s]))
  for (const s of next) {
    const p = prevById.get(s.id)
    if (!p || !sameServer(p, s)) return true
  }
  return false
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

function useOverviewData(identityKey: string, allowed: boolean) {
  const [result, setResult] = useState<{ identity: string; data: AgentOverview; at: number } | null>(null)
  const [loading, setLoading] = useState<boolean>(allowed)
  const [error, setError] = useState<string>("")
  const [offline, setOffline] = useState<boolean>(isBrowserOffline)
  const [reconnecting, setReconnecting] = useState<boolean>(false)

  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const coalesceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const queuedRef = useRef(false)
  const hadDataRef = useRef(false)
  const lastFetchStartedAtRef = useRef(0)
  const prevIdentityRef = useRef(identityKey)

  const clearScheduled = useCallback(() => {
    if (coalesceRef.current !== undefined) {
      clearTimeout(coalesceRef.current)
      coalesceRef.current = undefined
    }
  }, [])

  const abortInFlight = useCallback(() => {
    clearScheduled()
    abortRef.current?.abort()
    abortRef.current = null
    queuedRef.current = false
    seqRef.current += 1
  }, [clearScheduled])

  const scheduleRefreshRef = useRef<(opts?: { reconnect?: boolean; immediate?: boolean }) => void>(() => {})

  const fetchNow = useCallback(async (opts?: { reconnect?: boolean }): Promise<void> => {
    if (!allowed) return
    if (typeof document !== "undefined" && document.hidden) return
    if (isBrowserOffline()) {
      setOffline(true)
      setLoading(false)
      return
    }
    // A slow snapshot must make progress even if new patches keep arriving.
    if (abortRef.current) {
      queuedRef.current = true
      return
    }
    const controller = new AbortController()
    abortRef.current = controller
    lastFetchStartedAtRef.current = Date.now()
    const timeout = setTimeout(() => controller.abort(), POLL_INTERVAL_MS)
    const seq = ++seqRef.current
    if (!hadDataRef.current) setLoading(true)
    if (opts?.reconnect) setReconnecting(true)
    setError("")
    setOffline(false)

    try {
      const res = await fetch("/agents/overview/current", {
        cache: "no-store",
        signal: controller.signal,
      })
      if (seq !== seqRef.current) return
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        hadDataRef.current = false
        setResult(null)
        setError("Access denied. Agents overview is owner-only.")
        return
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      const data = (await res.json()) as AgentOverview
      if (seq !== seqRef.current) return
      if (!data || !Array.isArray(data.rows) || !Array.isArray(data.servers)) {
        throw new Error("Unexpected response format.")
      }
      hadDataRef.current = true
      setResult({ identity: identityKey, data, at: Number.isFinite(data.at) ? data.at : Date.now() })
      setError("")
    } catch (err) {
      if (seq !== seqRef.current) return
      if (isBrowserOffline()) {
        setOffline(true)
      } else if (controller.signal.aborted) {
        setError("The Agents overview took too long to load.")
      } else {
        const msg = err instanceof Error && err.message ? err.message : "Could not load agent overview."
        setError(msg)
      }
    } finally {
      clearTimeout(timeout)
      if (seq === seqRef.current) {
        abortRef.current = null
        setLoading(false)
        setReconnecting(false)
        if (queuedRef.current) {
          queuedRef.current = false
          if (typeof document === "undefined" || !document.hidden) {
            scheduleRefreshRef.current()
          }
        }
      }
    }
  }, [allowed, identityKey])

  const scheduleRefresh = useCallback((opts?: { reconnect?: boolean; immediate?: boolean }) => {
    if (!allowed) return
    if (typeof document !== "undefined" && document.hidden) return
    if (coalesceRef.current !== undefined) return
    const elapsed = lastFetchStartedAtRef.current > 0 ? Date.now() - lastFetchStartedAtRef.current : Infinity
    const delay = opts?.immediate
      ? REFRESH_COALESCE_MS
      : Math.max(REFRESH_COALESCE_MS, MIN_REFRESH_INTERVAL_MS - elapsed)
    coalesceRef.current = setTimeout(() => {
      coalesceRef.current = undefined
      if (typeof document !== "undefined" && document.hidden) return
      void fetchNow(opts)
    }, delay)
  }, [allowed, fetchNow])
  scheduleRefreshRef.current = scheduleRefresh

  // Clear immediately when identity or access changes.
  useEffect(() => {
    if (prevIdentityRef.current !== identityKey || !allowed) {
      prevIdentityRef.current = identityKey
      abortInFlight()
      hadDataRef.current = false
      lastFetchStartedAtRef.current = 0
      setResult(null)
      setError("")
      setReconnecting(false)
      setLoading(allowed)
    }
  }, [identityKey, allowed, abortInFlight])

  // Initial load + visibility / online / live invalidation wiring.
  useEffect(() => {
    if (!allowed) return
    void fetchNow()

    const offLive = useLiveStore.subscribe((next, prev) => {
      if (next.hellos !== prev.hellos) {
        // Avoid duplicating the initial mount fetch when the first hello arrives.
        const initialHello = prev.hellos === 0 && (
          abortRef.current !== null ||
          (hadDataRef.current && Date.now() - lastFetchStartedAtRef.current < MIN_REFRESH_INTERVAL_MS)
        )
        if (!initialHello) scheduleRefresh({ reconnect: true })
        return
      }
      // Refresh only on project updates or task/quest/server fields read by /agents/overview/current.
      if (
        next.project !== prev.project ||
        tasksAffectOverview(prev.allTasks, next.allTasks) ||
        questsAffectOverview(prev.quest, next.quest) ||
        serversAffectOverview(prev.server, next.server)
      ) {
        scheduleRefresh()
      }
    })
    const onVisibility = () => {
      if (document.hidden) {
        clearScheduled()
        queuedRef.current = false
      } else {
        scheduleRefresh({ reconnect: true })
      }
    }
    const onOnline = () => {
      setOffline(false)
      scheduleRefresh({ reconnect: true, immediate: true })
    }
    const onOffline = () => {
      setOffline(true)
    }
    document.addEventListener("visibilitychange", onVisibility)
    addEventListener("online", onOnline)
    addEventListener("offline", onOffline)
    const timer = setInterval(() => {
      if (!document.hidden && (!hadDataRef.current || Date.now() - lastFetchStartedAtRef.current >= POLL_INTERVAL_MS - MIN_REFRESH_INTERVAL_MS)) {
        void fetchNow()
      }
    }, POLL_INTERVAL_MS)

    return () => {
      abortInFlight()
      offLive()
      document.removeEventListener("visibilitychange", onVisibility)
      removeEventListener("online", onOnline)
      removeEventListener("offline", onOffline)
      clearInterval(timer)
    }
  }, [allowed, identityKey, fetchNow, scheduleRefresh, abortInFlight, clearScheduled])

  // Never show the previous owner's data during the render before effect cleanup.
  const current = allowed && result?.identity === identityKey ? result : null
  return {
    snapshot: current?.data ?? null,
    loading,
    error,
    offline,
    reconnecting,
    lastUpdated: current?.at ?? null,
    refresh: () => { abortInFlight(); void fetchNow({ reconnect: true }) },
  }
}

export function AgentsOverview({
  onBack,
  backLabel = "Back to All Gods",
}: {
  onBack?: () => void
  backLabel?: string
}) {
  const handleBack = onBack ?? (() => go(""))
  const live = useLiveStore(useShallow(s => ({
    me: s.me,
    seen: s.seen,
    projects: s.projectById,
    leaders: s.leaderById,
    quests: s.quest,
    tasks: s.allTasks,
    connState: s.state,
    outage: s.outage,
  })))

  const allowed = isOwner(live.me)
  const canFetch = allowed && live.seen
  const identityKey = `${live.me?.id ?? ""}:${live.me?.role ?? ""}:${allowed ? "1" : "0"}`

  const [filters, setFilters] = useState<OverviewFilters>(DEFAULT_FILTERS)
  const now = useSlowClock()
  const scrollRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const filtersId = useId()
  const [query, setQuery] = useState("")
  const [showFilters, setShowFilters] = useState(false)
  const [showStats, setShowStats] = useState(false)
  const [wide, setWide] = useState(() => typeof matchMedia !== "undefined" && matchMedia("(min-width: 1220px)").matches)

  useEffect(() => {
    const desktop = matchMedia("(min-width: 1220px)")
    const change = () => setWide(desktop.matches)
    desktop.addEventListener("change", change)
    return () => desktop.removeEventListener("change", change)
  }, [])

  useEffect(() => {
    if (showFilters) searchRef.current?.focus({ preventScroll: true })
  }, [showFilters])

  const { snapshot, loading: dataLoading, error, offline, reconnecting, lastUpdated, refresh } = useOverviewData(identityKey, canFetch)
  const loading = dataLoading || (allowed && !live.seen && !snapshot && !error)
  const quests = useMemo(() => new Map(live.quests.map(q => [q.id, q])), [live.quests])
  const tasks = useMemo(() => new Map(live.tasks.map(t => [`${t.quest}:${t.n}`, t])), [live.tasks])
  const index = useMemo(() => ({ projects: live.projects, leaders: live.leaders, quests, tasks }), [live.projects, live.leaders, quests, tasks])
  // Only active elapsed labels and open heartbeats tick each second. Stop projecting old data on access changes.
  const summary = useMemo(() => !snapshot || !canFetch ? null
    : summarizeOverview(snapshot, filters, Math.max(now, lastUpdated ?? now)), [snapshot, canFetch, filters, now, lastUpdated])
  const rows = useMemo(() => summary ? searchActivity(summary.rows, query, index) : [], [summary, query, index])
  const updateFilter = useCallback(<K extends keyof OverviewFilters>(key: K, value: OverviewFilters[K]) => {
    setFilters(prev => ({ ...prev, [key]: value }))
  }, [])
  const showWeek = useCallback(() => updateFilter("window", "7d"), [updateFilter])
  const resetFilters = useCallback(() => {
    setFilters(DEFAULT_FILTERS)
    setQuery("")
  }, [])
  const top = () => { if (scrollRef.current) scrollRef.current.scrollTop = 0 }
  const toggleFilters = () => {
    top()
    setShowFilters(!showFilters)
    if (!wide) setShowStats(false)
  }
  const projectName = (id: string) => live.projects.get(id)?.name ?? id
  const matches = `${rows.length} ${rows.length === 1 ? "match" : "matches"}`
  const applied = [
    filters.project && projectName(filters.project), filters.model && modelLabel(filters.model),
    filters.server && (filters.server === UNKNOWN_KEY ? "Unknown server" : filters.server),
    filters.role && roleLabel(filters.role), filters.status && stateLabel(filters.status),
    filters.window !== DEFAULT_FILTERS.window && filters.window, query.trim(),
  ].filter(Boolean)
  const showOffline = offline || live.connState === "closed" || !!live.outage?.offline
  const headSub = !allowed ? "Owner-only overview" : summary
    ? `${summary.counts.running} running · ${summary.counts.waiting} waiting`
    : loading ? "Loading snapshot…" : "Agent activity"
  const states: OverviewState[] = ["running", "waiting", "failed", "completed", "lost", "stopped"]

  return (
    <>
      <style>{agentsCss}</style>
      <div className="ao-page">
        <header className="ao-head">
          <Button kind="quiet" size="sm" className="ao-back" icon={<Icon name="back" size={16} />}
            aria-label={backLabel} onClick={handleBack}>Back</Button>
          <div className="ao-head-text">
            <h1>Agents</h1>
            <span className="ao-head-sub">{summary && showFilters && query.trim() ? matches : headSub}</span>
          </div>
          {summary && (
            <Button size="sm" className="ao-filter-toggle" icon={<Icon name="search" size={16} />}
              aria-label="Search and filters" aria-expanded={showFilters} aria-controls={filtersId} onClick={toggleFilters}>
              Filters
            </Button>
          )}
          {allowed && (
            <Button kind="quiet" size="sm" loading={reconnecting} icon={<Icon name="refresh" size={18} />}
              aria-label="Refresh agents overview" title="Refresh agents overview" onClick={refresh}>{null}</Button>
          )}
        </header>
        <div ref={scrollRef} className="ao-scroll">
          <div className="ao-inner">
            {!allowed ? (
              <Empty title="Agents overview is owner-only" text="Sign in as the global owner to view agent runs, models, servers and resource readings." tone="calm" />
            ) : (
              <>
                {showOffline && (
                  <div className="ao-notice" data-tone="bad" role="status">
                    <span>{lastUpdated ? `Offline · last snapshot at ${new Date(lastUpdated).toLocaleTimeString()}.` : "Offline · waiting for a connection."}</span>
                    <Button kind="quiet" size="sm" onClick={refresh}>Retry</Button>
                  </div>
                )}
                {!showOffline && reconnecting && <span className="gk-sr" role="status">Refreshing agent activity…</span>}
                {error && !loading && (
                  <div className="ao-notice" data-tone="bad" role="alert">
                    <span>Could not refresh Agents. {error}{lastUpdated && " Showing the last snapshot."}</span>
                    <Button kind="quiet" size="sm" onClick={refresh}>Try again</Button>
                  </div>
                )}
                {loading && !snapshot && (
                  <div role="status" aria-label="Loading Agents overview"><Skeleton lines={4} /></div>
                )}
                {summary && snapshot && (
                  <>
                    <section id={filtersId} className="ao-filters" aria-label="Search and filters" hidden={!showFilters}>
                      <Field label="Search activity" className="ao-search">
                        <input ref={searchRef} type="search" autoComplete="off" spellCheck={false} placeholder="Quest, task, agent or model"
                          value={query} onChange={event => setQuery(event.target.value)} />
                      </Field>
                      <Tabs label="Time window" value={filters.window} className="ao-window-tabs"
                        onChange={id => updateFilter("window", id as OverviewWindow)}
                        items={WINDOW_ORDER.map(w => ({ id: w, label: WINDOW_CONFIG[w].label }))} />
                      <div className="ao-filter-row">
                        <Field label="Workspace">
                          <select className="ao-filter-select" value={filters.project} onChange={e => updateFilter("project", e.target.value)}>
                            <option value="">All workspaces</option>
                            {filters.project && !summary.options.projects.includes(filters.project) &&
                              <option value={filters.project}>{projectName(filters.project)}</option>}
                            {summary.options.projects.map(p => <option key={p} value={p}>{projectName(p)}</option>)}
                          </select>
                        </Field>
                        {showFilters && (
                          <>
                            <Field label="Model">
                              <select className="ao-filter-select" value={filters.model} onChange={e => updateFilter("model", e.target.value)}>
                                <option value="">All models</option>
                                {filters.model && !summary.options.models.some(m => m.key === filters.model) &&
                                  <option value={filters.model}>{modelLabel(filters.model)}</option>}
                                {summary.options.models.map(m => (
                                  <option key={m.key} value={m.key} title={m.label}>{modelLabel(m.key)}</option>
                                ))}
                              </select>
                            </Field>
                            <Field label="Server">
                              <select className="ao-filter-select" value={filters.server} onChange={e => updateFilter("server", e.target.value)}>
                                <option value="">All servers</option>
                                {filters.server && !summary.options.servers.some(s => s.key === filters.server) &&
                                  <option value={filters.server}>{filters.server === UNKNOWN_KEY ? "Unknown" : filters.server}</option>}
                                {summary.options.servers.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
                              </select>
                            </Field>
                            <Field label="Status">
                              <select className="ao-filter-select" value={filters.status} onChange={e => updateFilter("status", e.target.value as "" | OverviewState)}>
                                <option value="">All statuses</option>
                                {states.map(s => <option key={s} value={s}>{stateLabel(s)}</option>)}
                              </select>
                            </Field>
                          </>
                        )}
                      </div>
                    </section>
                    {applied.length > 0 && (
                      <div className="ao-applied">
                        <span role="status">{matches} · {applied.join(" · ")}</span>
                        <Button kind="quiet" size="sm" onClick={resetFilters}>Reset filters</Button>
                      </div>
                    )}
                    <div className="ao-layout">
                      <div className="ao-overview">
                        <section className="ao-status-grid" aria-label="Status totals">
                          {(["", ...states] as const).map(s => {
                            const pressed = filters.status === s
                            const name = s ? totalLabel(s) : "All"
                            const count = s ? summary.counts[s] : summary.totalRows
                            return (
                              <button key={s || "all"} type="button" className="ao-status-card" data-state={s || "all"}
                                aria-pressed={pressed} aria-label={`${name} ${count}`}
                                onClick={() => updateFilter("status", pressed ? "" : s)}>
                                <span className="ao-status-value">{count}</span>
                                <span className="ao-status-label">{name}</span>
                              </button>
                            )
                          })}
                        </section>
                        {summary.coverage.partial && (
                          <p className="ao-partial" role="status"><Icon name="info" size={14} />Partial coverage · Snapshot limit reached</p>
                        )}
                      </div>
                      <Analytics summary={summary} servers={snapshot.servers} filters={filters} wide={wide} open={showStats}
                        onOpen={() => { setShowStats(!showStats); setShowFilters(false); top() }}
                        onToggle={(key, value) => { updateFilter(key, value); setShowStats(false); top() }} />
                      <Activity key={JSON.stringify([filters, query])} rows={rows} index={index}
                        empty={summary.viewState === "empty"}
                        showWeek={!applied.length && summary.earlierInWeek ? showWeek : undefined} />
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </>
  )
}
