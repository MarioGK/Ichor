/**
 * Live read-only Agents overview dashboard for the global owner.
 * Consumes GET /agents/overview/current, resolves permitted labels from live state,
 * and keeps filters, focus and scroll position intact across coalesced refreshes.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { AgentOverview } from "../../agents/overview.ts"
import { isOwner } from "../../rights.ts"
import type { Project, Quest, Task } from "../../types.ts"
import { Icon } from "../icons.tsx"
import { useLiveStore, useShallow } from "../live.ts"
import { agentsHref, proofHref, questHref } from "../places.ts"
import {
  DEFAULT_FILTERS,
  formatUsageValue,
  OVERVIEW_STATES,
  stateLabel,
  summarizeOverview,
  UNKNOWN_KEY,
  WINDOW_CONFIG,
  type DistributionItem,
  type OverviewFilters,
  type OverviewState,
  type OverviewWindow,
} from "./agents-overview-model.ts"
import { Button, Empty, formatMs, Meter, Plate, Skeleton, Tabs, Tag, useClock } from "./kit.tsx"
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
const POLL_INTERVAL_MS = 30_000
const WINDOW_ORDER: readonly OverviewWindow[] = ["1h", "6h", "24h", "7d"]

function toneOfState(state: OverviewState): "run" | "wait" | "done" | "bad" | "calm" {
  switch (state) {
    case "running": return "run"
    case "waiting": return "wait"
    case "completed": return "done"
    case "failed":
    case "lost":
      return "bad"
    case "stopped": return "calm"
  }
}

function toneOfServer(status: "fresh" | "stale" | "offline" | "unavailable"): "done" | "wait" | "bad" | "calm" {
  switch (status) {
    case "fresh": return "done"
    case "stale": return "wait"
    case "offline": return "bad"
    case "unavailable": return "calm"
  }
}

function serverStatusLabel(status: "fresh" | "stale" | "offline" | "unavailable", ageMs: number | null): string {
  if (status === "offline") return "Offline"
  if (status === "unavailable") return "Heartbeat unavailable"
  if (status === "stale") return ageMs !== null ? `Stale · ${formatMs(ageMs)} ago` : "Stale"
  return ageMs !== null ? `Fresh · ${formatMs(ageMs)} ago` : "Fresh"
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

function useOverviewData(identityKey: string, allowed: boolean) {
  const [snapshot, setSnapshot] = useState<AgentOverview | null>(null)
  const [loading, setLoading] = useState<boolean>(allowed)
  const [error, setError] = useState<string>("")
  const [offline, setOffline] = useState<boolean>(isBrowserOffline)
  const [reconnecting, setReconnecting] = useState<boolean>(false)
  const [lastUpdated, setLastUpdated] = useState<number | null>(null)

  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const coalesceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const queuedRef = useRef(false)
  const hadDataRef = useRef(false)
  const prevIdentityRef = useRef(identityKey)

  const abortInFlight = useCallback(() => {
    if (coalesceRef.current !== undefined) {
      clearTimeout(coalesceRef.current)
      coalesceRef.current = undefined
    }
    abortRef.current?.abort()
    abortRef.current = null
    queuedRef.current = false
    seqRef.current += 1
  }, [])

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
      if (res.status === 401 || res.status === 403) {
        hadDataRef.current = false
        setSnapshot(null)
        setLastUpdated(null)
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
      setSnapshot(data)
      setLastUpdated(typeof data.at === "number" && Number.isFinite(data.at) ? data.at : Date.now())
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
          void fetchNow()
        }
      }
    }
  }, [allowed])

  const scheduleRefresh = useCallback((opts?: { reconnect?: boolean }) => {
    if (!allowed) return
    if (typeof document !== "undefined" && document.hidden) return
    if (coalesceRef.current !== undefined) return
    coalesceRef.current = setTimeout(() => {
      coalesceRef.current = undefined
      void fetchNow(opts)
    }, REFRESH_COALESCE_MS)
  }, [allowed, fetchNow])

  // Clear immediately when identity or access changes.
  useEffect(() => {
    if (prevIdentityRef.current !== identityKey || !allowed) {
      prevIdentityRef.current = identityKey
      abortInFlight()
      hadDataRef.current = false
      setSnapshot(null)
      setLastUpdated(null)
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
      // Task-only batches deliberately leave the coarse snapshot unchanged.
      if (next.hellos !== prev.hellos) scheduleRefresh({ reconnect: true })
      else if (next.allTasks !== prev.allTasks || next.quest !== prev.quest ||
          next.project !== prev.project || next.server !== prev.server) scheduleRefresh()
    })
    const onVisibility = () => {
      if (!document.hidden) scheduleRefresh({ reconnect: true })
    }
    const onOnline = () => {
      setOffline(false)
      scheduleRefresh({ reconnect: true })
    }
    const onOffline = () => {
      setOffline(true)
    }
    document.addEventListener("visibilitychange", onVisibility)
    addEventListener("online", onOnline)
    addEventListener("offline", onOffline)
    const timer = setInterval(() => {
      if (!document.hidden) void fetchNow()
    }, POLL_INTERVAL_MS)

    return () => {
      abortInFlight()
      offLive()
      document.removeEventListener("visibilitychange", onVisibility)
      removeEventListener("online", onOnline)
      removeEventListener("offline", onOffline)
      clearInterval(timer)
    }
  }, [allowed, identityKey, fetchNow, scheduleRefresh, abortInFlight])

  return {
    snapshot,
    loading,
    error,
    offline,
    reconnecting,
    lastUpdated,
    refresh: () => { abortInFlight(); void fetchNow({ reconnect: true }) },
  }
}

function DistributionChart({
  title,
  items,
  selectedKey,
  onToggle,
  meta,
  emptyText,
}: {
  title: string
  items: readonly DistributionItem[]
  selectedKey: string
  onToggle: (key: string) => void
  meta: string
  emptyText: string
}) {
  const maxTotal = useMemo(() => Math.max(1, ...items.map(it => it.total)), [items])
  return (
    <Plate as="section" className="ao-card" aria-label={title}>
      <div className="ao-card-head">
        <h2>{title}</h2>
        <span className="ao-card-meta">{meta}</span>
      </div>
      {!items.length ? (
        <p className="ao-muted">{emptyText}</p>
      ) : (
        <ul className="ao-dist-list">
          {items.map(item => {
            const active = selectedKey === item.key
            const widthPct = (n: number) => `${(n / maxTotal) * 100}%`
            const summaryText = [
              item.running ? `${item.running} running` : "",
              item.waiting ? `${item.waiting} waiting` : "",
              item.completed ? `${item.completed} completed` : "",
              item.failed ? `${item.failed} failed` : "",
              item.lost ? `${item.lost} lost` : "",
              item.stopped ? `${item.stopped} stopped` : "",
            ].filter(Boolean).join(", ")
            return (
              <li key={item.key}>
                <button
                  type="button"
                  className="ao-dist-btn"
                  aria-pressed={active}
                  onClick={() => onToggle(active ? "" : item.key)}
                >
                  <span className="ao-dist-top">
                    <span className="ao-dist-name">
                      {item.label}
                      {item.provider ? <small> · {item.provider}</small> : null}
                    </span>
                    <span className="ao-dist-num">{item.total}</span>
                  </span>
                  <span className="ao-dist-track" aria-hidden="true">
                    {OVERVIEW_STATES.map(s => item[s] > 0 ? (
                      <span
                        key={s}
                        className="ao-dist-seg"
                        data-state={s}
                        style={{ width: widthPct(item[s]) }}
                      />
                    ) : null)}
                  </span>
                  <span className="ao-sr-only">{summaryText || "0 runs"}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </Plate>
  )
}

export function AgentsOverview() {
  const live = useLiveStore(useShallow(s => ({
    me: s.me,
    projects: s.project,
    quests: s.quest,
    tasks: s.allTasks,
    connState: s.state,
    outage: s.outage,
  })))

  const allowed = isOwner(live.me)
  const identityKey = `${live.me?.id ?? ""}:${live.me?.role ?? ""}:${allowed ? "1" : "0"}`

  const [filters, setFilters] = useState<OverviewFilters>(DEFAULT_FILTERS)
  const now = useClock()
  const scrollRef = useRef<HTMLDivElement>(null)

  const { snapshot, loading, error, offline, reconnecting, lastUpdated, refresh } = useOverviewData(identityKey, allowed)

  const projectById = useMemo(() => {
    const map = new Map<string, Project>()
    for (const p of live.projects) map.set(p.id, p)
    return map
  }, [live.projects])

  const questById = useMemo(() => {
    const map = new Map<string, Quest>()
    for (const q of live.quests) map.set(q.id, q)
    return map
  }, [live.quests])

  const taskByQuestN = useMemo(() => {
    const map = new Map<string, Task>()
    for (const t of live.tasks) map.set(`${t.quest}:${t.n}`, t)
    return map
  }, [live.tasks])

  const summary = useMemo(() => {
    if (!snapshot) return null
    // A just-ended run can be newer than the last one-second clock tick.
    return summarizeOverview(snapshot, filters, Math.max(now, lastUpdated ?? now))
  }, [snapshot, filters, now, lastUpdated])

  const hasActiveFilters =
    filters.project !== "" ||
    filters.model !== "" ||
    filters.server !== "" ||
    filters.status !== "" ||
    (filters.role ?? "") !== "" ||
    filters.window !== DEFAULT_FILTERS.window

  const updateFilter = useCallback(<K extends keyof OverviewFilters>(key: K, value: OverviewFilters[K]) => {
    setFilters(prev => ({ ...prev, [key]: value }))
  }, [])

  const resetFilters = useCallback(() => {
    setFilters(DEFAULT_FILTERS)
  }, [])

  const projectName = (id: string) => projectById.get(id)?.name ?? id

  const maxBucketValue = useMemo(() => {
    if (!summary) return 1
    let max = 1
    for (const b of summary.buckets) {
      max = Math.max(max, b.completed, b.failed, b.lost, b.stopped)
    }
    return max
  }, [summary])

  const socketOffline = live.connState === "closed" || !!live.outage?.offline
  const showOffline = offline || socketOffline

  if (!allowed) {
    return (
      <>
        <style>{agentsCss}</style>
        <div className="ao-page">
          <header className="ao-head">
            <div className="ao-head-text">
              <h1>Agents</h1>
              <span className="ao-head-sub">Owner-only overview</span>
            </div>
          </header>
          <div className="ao-scroll">
            <div className="ao-inner">
              <Empty
                title="Agents overview is owner-only"
                text="Sign in as the global owner to view agent runs, models, servers and resource readings."
                tone="calm"
              />
            </div>
          </div>
        </div>
      </>
    )
  }

  const headSub = summary
    ? `${summary.counts.running} running · ${summary.counts.waiting} waiting · ${summary.totalRows} in ${summary.window.label}`
    : loading
      ? "Loading snapshot…"
      : "Live agent activity"

  return (
    <>
      <style>{agentsCss}</style>
      <div className="ao-page">
        <header className="ao-head">
          <div className="ao-head-text">
            <h1>Agents</h1>
            <span className="ao-head-sub">{headSub}</span>
          </div>
          <Button
            kind="quiet"
            size="sm"
            loading={reconnecting}
            icon={<Icon name="refresh" size={16} />}
            aria-label="Refresh agents overview"
            onClick={refresh}
          >
            Refresh
          </Button>
        </header>

        <div ref={scrollRef} className="ao-scroll">
          <div className="ao-inner">
            {showOffline && (
              <div className="ao-notice" data-tone="bad" role="status">
                <div className="ao-notice-text">
                  <strong>Offline · showing last known snapshot.</strong>
                  <span>{lastUpdated ? `Last updated ${formatMs(Math.max(0, now - lastUpdated))} ago.` : "Waiting for a connection."}</span>
                </div>
                <Button kind="quiet" size="sm" onClick={refresh}>Retry</Button>
              </div>
            )}

            {!showOffline && reconnecting && (
              <div className="ao-notice" data-tone="run" role="status">
                <div className="ao-notice-text">
                  <strong>Reconnecting…</strong>
                  <span>Refreshing agent activity without clearing your filters or scroll position.</span>
                </div>
              </div>
            )}

            {error && !loading && (
              <div className="ao-notice" data-tone="bad" role="alert">
                <div className="ao-notice-text">
                  <strong>Could not refresh Agents overview.</strong>
                  <span>{error}</span>
                </div>
                <Button kind="quiet" size="sm" onClick={refresh}>Try again</Button>
              </div>
            )}

            {loading && !snapshot && (
              <div className="ao-grid" role="status" aria-label="Loading Agents overview">
                <Skeleton lines={3} />
                <Skeleton lines={4} />
                <Skeleton lines={4} />
                <Skeleton lines={3} />
              </div>
            )}

            {summary && (
              <>
                {summary.coverage.partial && (
                  <div className="ao-notice" data-tone="calm" role="status">
                    <div className="ao-notice-text">
                      <strong>Partial coverage</strong>
                      <span>Some historical or remote records could not be included in this snapshot.</span>
                    </div>
                  </div>
                )}

                <Plate as="section" className="ao-filters" aria-label="Filters">
                  <div className="ao-filter-actions">
                    <div className="ao-window-tabs">
                      <Tabs
                        label="Time window"
                        value={filters.window}
                        onChange={id => updateFilter("window", id as OverviewWindow)}
                        items={WINDOW_ORDER.map(w => ({ id: w, label: WINDOW_CONFIG[w].label }))}
                      />
                    </div>
                    {hasActiveFilters && (
                      <Button kind="quiet" size="sm" onClick={resetFilters}>Reset filters</Button>
                    )}
                  </div>

                  <div className="ao-filter-row">
                    <label className="gk-field">
                      <span>Workspace</span>
                      <select
                        className="ao-filter-select"
                        value={filters.project}
                        onChange={e => updateFilter("project", e.target.value)}
                      >
                        <option value="">All workspaces</option>
                        {summary.options.projects.map(p => (
                          <option key={p} value={p}>{projectName(p)}</option>
                        ))}
                      </select>
                    </label>

                    <label className="gk-field">
                      <span>Model</span>
                      <select
                        className="ao-filter-select"
                        value={filters.model}
                        onChange={e => updateFilter("model", e.target.value)}
                      >
                        <option value="">All models</option>
                        {summary.options.models.map(m => (
                          <option key={m.key} value={m.key}>{m.label}</option>
                        ))}
                      </select>
                    </label>

                    <label className="gk-field">
                      <span>Server</span>
                      <select
                        className="ao-filter-select"
                        value={filters.server}
                        onChange={e => updateFilter("server", e.target.value)}
                      >
                        <option value="">All servers</option>
                        {summary.options.servers.map(s => (
                          <option key={s.key} value={s.key}>{s.label}</option>
                        ))}
                      </select>
                    </label>

                    <label className="gk-field">
                      <span>Status</span>
                      <select
                        className="ao-filter-select"
                        value={filters.status}
                        onChange={e => updateFilter("status", e.target.value as "" | OverviewState)}
                      >
                        <option value="">All statuses</option>
                        {OVERVIEW_STATES.map(s => (
                          <option key={s} value={s}>{stateLabel(s)}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                </Plate>

                <section aria-label="Status totals">
                  <div className="ao-status-grid">
                    {OVERVIEW_STATES.map(s => {
                      const pressed = filters.status === s
                      return (
                        <button
                          key={s}
                          type="button"
                          className="ao-status-card"
                          data-state={s}
                          aria-pressed={pressed}
                          onClick={() => updateFilter("status", pressed ? "" : s)}
                        >
                          <span className="ao-status-label">{stateLabel(s)}</span>
                          <span className="ao-status-value">{summary.counts[s]}</span>
                        </button>
                      )
                    })}
                  </div>
                </section>

                <div className="ao-kpi-line" aria-label="Run summary">
                  <span>
                    Runs (waits excluded): <strong>{summary.runCount}</strong>
                  </span>
                  <span>
                    Pass rate:{" "}
                    <strong>
                      {summary.successRate === null
                        ? "Unavailable"
                        : `${Math.round(summary.successRate * 100)}% (${summary.counts.completed}/${summary.outcomeDenominator})`}
                    </strong>
                  </span>
                  <span>
                    Avg elapsed:{" "}
                    <strong>{summary.elapsed.avgMs === null ? "Unavailable" : formatMs(summary.elapsed.avgMs)}</strong>
                  </span>
                  <span>
                    Longest:{" "}
                    <strong>{summary.elapsed.maxMs === null ? "Unavailable" : formatMs(summary.elapsed.maxMs)}</strong>
                  </span>
                </div>

                <div className="ao-grid">
                  <Plate as="section" className="ao-card ao-grid-wide" aria-label="Outcomes over time">
                    <div className="ao-card-head">
                      <h2>Outcomes over time</h2>
                      <span className="ao-card-meta">By ended time · {summary.window.label}</span>
                    </div>
                    <div className="ao-chart-wrap">
                      <div className="ao-buckets" aria-hidden="true">
                        {summary.buckets.map(b => {
                          const h = (n: number) => `${Math.max(n > 0 ? 4 : 0, Math.round((n / maxBucketValue) * 100))}%`
                          return (
                            <div key={b.index} className="ao-bucket">
                              <div className="ao-bucket-bars">
                                {b.completed > 0 && <span className="ao-bar" data-kind="completed" style={{ height: h(b.completed) }} />}
                                {b.failed > 0 && <span className="ao-bar" data-kind="failed" style={{ height: h(b.failed) }} />}
                                {b.lost > 0 && <span className="ao-bar" data-kind="lost" style={{ height: h(b.lost) }} />}
                                {b.stopped > 0 && <span className="ao-bar" data-kind="stopped" style={{ height: h(b.stopped) }} />}
                              </div>
                              <span className="ao-bucket-label">{b.label}</span>
                            </div>
                          )
                        })}
                      </div>
                      <div className="ao-legend">
                        <span className="ao-legend-item"><span className="ao-swatch" data-kind="completed" />Completed</span>
                        <span className="ao-legend-item"><span className="ao-swatch" data-kind="failed" />Failed</span>
                        <span className="ao-legend-item"><span className="ao-swatch" data-kind="lost" />Lost</span>
                        <span className="ao-legend-item"><span className="ao-swatch" data-kind="stopped" />Stopped</span>
                      </div>
                      <table className="ao-sr-only">
                        <caption>Historical outcomes by time bucket</caption>
                        <thead>
                          <tr>
                            <th scope="col">Bucket</th>
                            <th scope="col">Completed</th>
                            <th scope="col">Failed</th>
                            <th scope="col">Lost</th>
                            <th scope="col">Stopped</th>
                          </tr>
                        </thead>
                        <tbody>
                          {summary.buckets.map(b => (
                            <tr key={b.index}>
                              <th scope="row">{b.label}</th>
                              <td>{b.completed}</td>
                              <td>{b.failed}</td>
                              <td>{b.lost}</td>
                              <td>{b.stopped}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {summary.coverage.unbucketedOutcomes > 0 && (
                        <p className="ao-muted">
                          {summary.coverage.unbucketedOutcomes} ended {summary.coverage.unbucketedOutcomes === 1 ? "run is" : "runs are"} missing an end time and cannot be placed in a bucket.
                        </p>
                      )}
                    </div>
                  </Plate>

                  <DistributionChart
                    title="Workload by server"
                    items={summary.byServer}
                    selectedKey={filters.server}
                    onToggle={key => updateFilter("server", key)}
                    meta={`${summary.byServer.length} ${summary.byServer.length === 1 ? "server" : "servers"}`}
                    emptyText="No runs in this selection."
                  />

                  <DistributionChart
                    title="Workload by model"
                    items={summary.byModel}
                    selectedKey={filters.model}
                    onToggle={key => updateFilter("model", key)}
                    meta={`${summary.byModel.length} ${summary.byModel.length === 1 ? "model" : "models"}`}
                    emptyText="No runs in this selection."
                  />

                  <DistributionChart
                    title="Workload by role"
                    items={summary.byRole}
                    selectedKey={filters.role ?? ""}
                    onToggle={key => updateFilter("role", key)}
                    meta={`${summary.byRole.length} ${summary.byRole.length === 1 ? "role" : "roles"}`}
                    emptyText="No runs in this selection."
                  />

                  <Plate as="section" className="ao-card" aria-label="Failure reasons">
                    <div className="ao-card-head">
                      <h2>Failure reasons</h2>
                      <span className="ao-card-meta">{summary.counts.failed} failed</span>
                    </div>
                    {summary.failures.length === 0 ? (
                      <p className="ao-muted">No failed runs in this selection (0 failed).</p>
                    ) : (
                      <ul className="ao-fail-list">
                        {summary.failures.map(f => (
                          <li key={f.reason} className="ao-fail-row">
                            <span className="ao-fail-reason">{f.reason}</span>
                            <span className="ao-dist-num">{f.count}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    {(summary.counts.lost > 0 || summary.counts.stopped > 0) && (
                      <p className="ao-muted">
                        Kept separate from failures: {summary.counts.lost} lost, {summary.counts.stopped} stopped.
                      </p>
                    )}
                  </Plate>

                  <Plate as="section" className="ao-card" aria-label="Server heartbeats">
                    <div className="ao-card-head">
                      <h2>Server heartbeats</h2>
                      <span className="ao-card-meta">Stale after 60s</span>
                    </div>
                    {filters.server === UNKNOWN_KEY ? (
                      <p className="ao-muted">Showing runs with no server assigned.</p>
                    ) : summary.servers.length === 0 ? (
                      <p className="ao-muted">No server heartbeats available.</p>
                    ) : (
                      <ul className="ao-server-list">
                        {summary.servers.map(s => (
                          <li key={s.id} className="ao-server-item" data-status={s.status}>
                            <div className="ao-server-top">
                              <strong>{s.id}</strong>
                              <Tag tone={toneOfServer(s.status)} shape="dot">
                                {serverStatusLabel(s.status, s.ageMs)}
                              </Tag>
                            </div>
                            <div className="ao-server-metrics">
                              <span>
                                Load: {s.load === null ? "Unavailable" : s.load.toFixed(2)}
                              </span>
                              <span>
                                Free: {s.freeGiB === null ? "Unavailable" : `${s.freeGiB.toFixed(1)} GiB`}
                              </span>
                              <span>
                                Total: {s.totalGiB === null ? "Unavailable" : `${s.totalGiB.toFixed(1)} GiB`}
                              </span>
                            </div>
                            {s.usedRatio !== null && s.usedGiB !== null && s.totalGiB !== null && (
                              <Meter
                                size="sm"
                                label={`Disk used · ${s.usedGiB.toFixed(1)}/${s.totalGiB.toFixed(1)} GiB`}
                                value={s.usedRatio}
                                tone={s.usedRatio > 0.9 ? "bad" : s.status === "stale" ? "wait" : "calm"}
                              />
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </Plate>

                  <Plate as="section" className="ao-card" aria-label="Verified usage">
                    <div className="ao-card-head">
                      <h2>Verified usage</h2>
                      <span className="ao-card-meta">
                        {summary.coverage.rowsWithUsage}/{summary.totalRows} runs
                      </span>
                    </div>
                    {summary.usage.length === 0 ? (
                      <p className="ao-muted">No verified usage records in this selection.</p>
                    ) : (
                      <ul className="ao-usage-list">
                        {summary.usage.map(u => (
                          <li key={u.key} className="ao-usage-row">
                            <span>{u.label}</span>
                            <span className="ao-dist-num">
                              {formatUsageValue(u.total, u.unit)} ({u.rows} {u.rows === 1 ? "run" : "runs"})
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </Plate>

                  <Plate as="section" className="ao-card ao-grid-wide" aria-label="Agent activity">
                    <div className="ao-card-head">
                      <h2>Activity</h2>
                      <span className="ao-card-meta">
                        {summary.rows.length} {summary.rows.length === 1 ? "run" : "runs"}
                      </span>
                    </div>

                    {summary.viewState === "empty" && (
                      <Empty
                        title="No agent activity yet"
                        text="Active and recent agent runs will appear here once agents start working."
                        tone="calm"
                      />
                    )}

                    {summary.viewState === "filtered-empty" && (
                      <Empty
                        title="No matching runs"
                        text="Try widening the time window or resetting the active filters."
                        tone="calm"
                        action={<Button kind="quiet" size="sm" onClick={resetFilters}>Reset filters</Button>}
                      />
                    )}

                    {summary.rows.length > 0 && (
                      <ul className="ao-run-list">
                        {summary.rows.map(row => {
                          const project = projectById.get(row.project)
                          const quest = row.quest ? questById.get(row.quest) : undefined
                          const task = row.quest && row.task !== null
                            ? taskByQuestN.get(`${row.quest}:${row.task}`)
                            : undefined
                          const canLinkQuest = !!(project && quest && quest.project === project.id)
                          const scope = project ? { at: "w" as const, id: project.id } : undefined
                          const qLabel = quest
                            ? `#${quest.n} ${quest.title}`
                            : row.quest
                              ? `Quest ${row.quest}`
                              : "No quest"
                          const tLabel = row.task !== null
                            ? task
                              ? `Task ${row.task}: ${task.title}`
                              : `Task ${row.task}`
                            : null
                          return (
                            <li key={row.id} className="ao-run-item" data-state={row.state}>
                              <div className="ao-run-top">
                                <div className="ao-run-title">
                                  <Tag tone={toneOfState(row.state)} pulse={row.state === "running"}>
                                    {stateLabel(row.state)}
                                  </Tag>
                                  <span>{row.roleLabel}</span>
                                  <span>·</span>
                                  <span>{qLabel}</span>
                                </div>
                                <span className="ao-dist-num">
                                  {row.elapsedMs === null ? "Elapsed unavailable" : formatMs(row.elapsedMs)}
                                </span>
                              </div>

                              <div className="ao-run-meta">
                                <span>Workspace: {projectName(row.project)}</span>
                                {tLabel && <span>{tLabel}</span>}
                                <span>
                                  Model: {row.model ?? "Unavailable"}
                                  {row.provider ? ` (${row.provider})` : ""}
                                </span>
                                <span>Server: {row.server ?? "Unavailable"}</span>
                              </div>

                              {row.reason && (
                                <p className="ao-run-reason">{row.reason}</p>
                              )}

                              {canLinkQuest && scope && quest && (
                                <div className="ao-run-links">
                                  <a className="ao-link" href={questHref(scope, quest.id)}>Quest</a>
                                  <a className="ao-link" href={agentsHref(scope, quest.id)}>Agents</a>
                                  <a className="ao-link" href={proofHref(scope, quest.id)}>Proof</a>
                                </div>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </Plate>
                </div>

                <p className="ao-coverage">
                  Coverage: {summary.coverage.totalKnownRows} known runs ·{" "}
                  {summary.coverage.rowsMissingStart} missing start time ·{" "}
                  {summary.coverage.rowsMissingModel} missing model ·{" "}
                  {summary.coverage.rowsMissingServer} missing server ·{" "}
                  {summary.coverage.staleServers} stale / {summary.coverage.offlineServers} offline / {summary.coverage.unavailableServers} unavailable servers.
                </p>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  )
}
