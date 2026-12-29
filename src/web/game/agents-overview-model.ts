/**
 * Pure projection and summarization for the owner-only Agents dashboard.
 * No React, no DOM, no fetch, no side effects.
 */
import type { AgentOverview } from "../../agents/overview.ts"

export type OverviewRow = AgentOverview["rows"][number]
export type OverviewServer = AgentOverview["servers"][number]
export type OverviewState = OverviewRow["state"]
export type OverviewUsage = NonNullable<OverviewRow["usage"]>[number]

export type OverviewWindow = "1h" | "6h" | "24h" | "7d"

export type OverviewFilters = {
  window: OverviewWindow
  project: string
  model: string
  server: string
  status: "" | OverviewState
  role?: string
}

export const DEFAULT_FILTERS: OverviewFilters = {
  window: "24h",
  project: "",
  model: "",
  server: "",
  status: "",
  role: "",
}

export const UNKNOWN_KEY = "__unknown__"
export const HEARTBEAT_STALE_MS = 60_000

export const OVERVIEW_STATES: readonly OverviewState[] = [
  "running",
  "waiting",
  "completed",
  "failed",
  "lost",
  "stopped",
]

export const WINDOW_CONFIG: Record<
  OverviewWindow,
  { label: string; ms: number; buckets: number; bucketMs: number }
> = {
  "1h": { label: "1h", ms: 3_600_000, buckets: 6, bucketMs: 600_000 },
  "6h": { label: "6h", ms: 21_600_000, buckets: 6, bucketMs: 3_600_000 },
  "24h": { label: "24h", ms: 86_400_000, buckets: 8, bucketMs: 10_800_000 },
  "7d": { label: "7d", ms: 604_800_000, buckets: 7, bucketMs: 86_400_000 },
}

export type StatusCounts = Record<OverviewState, number>

export type OverviewBucket = {
  index: number
  start: number
  end: number
  label: string
  completed: number
  failed: number
  lost: number
  stopped: number
  total: number
}

export type DistributionItem = {
  key: string
  label: string
  provider?: string
  unknown?: boolean
  running: number
  waiting: number
  completed: number
  failed: number
  lost: number
  stopped: number
  total: number
}

export type FailureCause = {
  reason: string
  unknown?: boolean
  count: number
}

export type UsageTotal = {
  key: string
  label: string
  unit: string
  total: number
  entries: number
  rows: number
}

export type ServerReadingStatus = "fresh" | "stale" | "offline" | "unavailable"

export type ServerReading = {
  id: string
  online: boolean
  at: number | null
  ageMs: number | null
  status: ServerReadingStatus
  load: number | null
  freeGiB: number | null
  totalGiB: number | null
  usedGiB: number | null
  usedRatio: number | null
}

export type OverviewRowView = OverviewRow & {
  roleLabel: string
  elapsedMs: number | null
  modelKey: string
  serverKey: string
  providerLabel: string | null
}

export type OverviewCoverage = {
  partial: boolean
  snapshotAt: number
  totalKnownRows: number
  unbucketedOutcomes: number
  rowsMissingStart: number
  rowsMissingServer: number
  rowsMissingModel: number
  rowsWithUsage: number
  rowsWithoutUsage: number
  staleServers: number
  offlineServers: number
  unavailableServers: number
}

export type OverviewSummary = {
  viewState: "empty" | "filtered-empty" | "ready"
  earlierInWeek: boolean
  window: { id: OverviewWindow; label: string; start: number; end: number; bucketMs: number }
  counts: StatusCounts
  totalRows: number
  runCount: number
  outcomeDenominator: number
  successRate: number | null
  buckets: OverviewBucket[]
  byServer: DistributionItem[]
  byModel: DistributionItem[]
  byRole: DistributionItem[]
  failures: FailureCause[]
  usage: UsageTotal[]
  servers: ServerReading[]
  elapsed: { avgMs: number | null; maxMs: number | null; measured: number; missing: number }
  rows: OverviewRowView[]
  options: {
    projects: string[]
    models: { key: string; label: string }[]
    servers: { key: string; label: string }[]
  }
  coverage: OverviewCoverage
}

function emptyCounts(): StatusCounts {
  return { running: 0, waiting: 0, completed: 0, failed: 0, lost: 0, stopped: 0 }
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v)
}

export function roleLabel(role: string): string {
  const key = role.trim().toLowerCase()
  if (key === "judge" || key === "angel") return "Angel"
  if (key === "builder") return "Builder"
  if (key === "tester") return "Tester"
  if (key === "scout") return "Scout"
  if (key === "repair") return "Repair"
  if (key === "leader") return "Leader"
  if (key === "god") return "God"
  if (key === "check" || key === "checker") return "Checker"
  if (key === "short") return "Quick check"
  return role.trim() ? role.trim().charAt(0).toUpperCase() + role.trim().slice(1) : "Unknown"
}

export function stateLabel(state: OverviewState): string {
  switch (state) {
    case "running": return "Running"
    case "waiting": return "Waiting"
    case "completed": return "Completed"
    case "failed": return "Failed"
    case "lost": return "Lost"
    case "stopped": return "Stopped"
  }
}

export function isActiveState(state: OverviewState): boolean {
  return state === "running" || state === "waiting"
}

export function rowElapsedMs(row: OverviewRow, now: number): number | null {
  if (!isFiniteNum(row.started)) return null
  if (isFiniteNum(row.ended)) return Math.max(0, row.ended - row.started)
  if (isActiveState(row.state)) return Math.max(0, now - row.started)
  return null
}

function formatBucketLabel(ts: number, window: OverviewWindow): string {
  const d = new Date(ts)
  if (!Number.isFinite(d.getTime())) return "—"
  const hh = String(d.getUTCHours()).padStart(2, "0")
  const mm = String(d.getUTCMinutes()).padStart(2, "0")
  if (window === "7d") {
    const mon = d.toLocaleString("en-US", { month: "short", timeZone: "UTC" })
    return `${mon} ${d.getUTCDate()}`
  }
  return `${hh}:${mm}`
}

/**
 * Deduplicate identical row IDs (keeping the latest timestamp) while keeping
 * distinct retry runs for the same quest/task as separate outcomes.
 */
function dedupeRows(rows: readonly OverviewRow[]): OverviewRow[] {
  const byId = new Map<string, OverviewRow>()
  for (const row of rows) {
    const prev = byId.get(row.id)
    if (!prev) {
      byId.set(row.id, row)
      continue
    }
    const prevAt = prev.ended ?? prev.started ?? -Infinity
    const nextAt = row.ended ?? row.started ?? -Infinity
    if (nextAt >= prevAt) byId.set(row.id, row)
  }
  return [...byId.values()]
}

function keyOfNullable(value: string | null | undefined): string {
  const clean = typeof value === "string" ? value.trim() : ""
  return clean ? clean : UNKNOWN_KEY
}

function labelOfKey(key: string, format?: (s: string) => string): string {
  if (key === UNKNOWN_KEY) return "Unknown"
  return format ? format(key) : key
}

function addDistribution(
  map: Map<string, DistributionItem>,
  key: string,
  label: string,
  state: OverviewState,
  opts?: { unknown?: boolean; provider?: string | null },
) {
  let item = map.get(key)
  if (!item) {
    item = {
      key,
      label,
      ...(opts?.unknown ? { unknown: true } : {}),
      ...(opts?.provider ? { provider: opts.provider } : {}),
      running: 0,
      waiting: 0,
      completed: 0,
      failed: 0,
      lost: 0,
      stopped: 0,
      total: 0,
    }
    map.set(key, item)
  } else if (!item.provider && opts?.provider) {
    item.provider = opts.provider
  }
  item[state] += 1
  item.total += 1
}

function sortDistribution(map: Map<string, DistributionItem>): DistributionItem[] {
  return [...map.values()].sort((a, b) => {
    const activeDiff = (b.running + b.waiting) - (a.running + a.waiting)
    if (activeDiff !== 0) return activeDiff
    if (b.total !== a.total) return b.total - a.total
    return a.label.localeCompare(b.label)
  })
}

const STATE_ORDER: Record<OverviewState, number> = {
  running: 0,
  waiting: 1,
  failed: 2,
  lost: 3,
  stopped: 4,
  completed: 5,
}

function sortRows(rows: OverviewRowView[]): OverviewRowView[] {
  return rows.sort((a, b) => {
    const orderDiff = STATE_ORDER[a.state] - STATE_ORDER[b.state]
    if (orderDiff !== 0) return orderDiff
    if (isActiveState(a.state)) {
      const aStart = isFiniteNum(a.started) ? a.started : Number.POSITIVE_INFINITY
      const bStart = isFiniteNum(b.started) ? b.started : Number.POSITIVE_INFINITY
      if (aStart !== bStart) return aStart - bStart
    } else {
      const aAt = a.ended ?? a.started ?? Number.NEGATIVE_INFINITY
      const bAt = b.ended ?? b.started ?? Number.NEGATIVE_INFINITY
      if (aAt !== bAt) return bAt - aAt
    }
    return a.id.localeCompare(b.id)
  })
}

export function summarizeServers(
  servers: readonly OverviewServer[],
  serverFilter: string,
  now: number,
): ServerReading[] {
  const byId = new Map<string, OverviewServer>()
  for (const s of servers) {
    const prev = byId.get(s.id)
    if (!prev || (s.at ?? -Infinity) >= (prev.at ?? -Infinity)) {
      byId.set(s.id, s)
    }
  }
  const list = [...byId.values()].filter(s => {
    if (!serverFilter) return true
    if (serverFilter === UNKNOWN_KEY) return false
    return s.id === serverFilter
  })
  return list
    .map<ServerReading>(s => {
      const hasAt = isFiniteNum(s.at)
      const ageMs = hasAt ? Math.max(0, now - s.at!) : null
      const status: ServerReadingStatus = !s.online
        ? "offline"
        : !hasAt
          ? "unavailable"
          : (now - s.at!) > HEARTBEAT_STALE_MS
            ? "stale"
            : "fresh"
      const load = isFiniteNum(s.load) ? s.load : null
      const freeGiB = isFiniteNum(s.freeGiB) ? s.freeGiB : null
      const totalGiB = isFiniteNum(s.totalGiB) && s.totalGiB > 0 ? s.totalGiB : null
      const usedGiB = totalGiB !== null && freeGiB !== null ? Math.max(0, totalGiB - freeGiB) : null
      const usedRatio = usedGiB !== null && totalGiB !== null ? Math.max(0, Math.min(1, usedGiB / totalGiB)) : null
      return {
        id: s.id,
        online: !!s.online,
        at: hasAt ? s.at! : null,
        ageMs,
        status,
        load,
        freeGiB,
        totalGiB,
        usedGiB,
        usedRatio,
      }
    })
    .sort((a, b) => {
      const rank = (r: ServerReadingStatus) => r === "fresh" ? 0 : r === "stale" ? 1 : r === "unavailable" ? 2 : 3
      const diff = rank(a.status) - rank(b.status)
      if (diff !== 0) return diff
      return a.id.localeCompare(b.id)
    })
}

export function summarizeOverview(
  snapshot: AgentOverview,
  filters: OverviewFilters,
  now: number,
): OverviewSummary {
  const winCfg = WINDOW_CONFIG[filters.window] ?? WINDOW_CONFIG["24h"]
  const windowEnd = now
  const windowStart = now - winCfg.ms

  const allRows = dedupeRows(snapshot.rows ?? [])
  const projectSet = new Set<string>()
  const modelKeys = new Set<string>()
  const serverKeys = new Set<string>()
  for (const r of allRows) {
    if (r.project) projectSet.add(r.project)
    modelKeys.add(keyOfNullable(r.model))
    serverKeys.add(keyOfNullable(r.server))
  }
  for (const s of snapshot.servers ?? []) {
    if (s.id) serverKeys.add(s.id)
  }

  // Workload bars use visible role names. Resolve aliases on both sides (e.g. Angel).
  const facetRole = filters.role?.trim() ? roleLabel(filters.role).toLowerCase() : ""

  const matchesFacets = (row: OverviewRow) => {
    if (filters.project && row.project !== filters.project) return false
    if (filters.model && keyOfNullable(row.model) !== filters.model) return false
    if (filters.server && keyOfNullable(row.server) !== filters.server) return false
    if (facetRole && roleLabel(row.role).toLowerCase() !== facetRole) return false
    return true
  }

  const inWindowOrActive = (row: OverviewRow): "active" | "in-window" | "unbucketed" | "outside" => {
    if (isActiveState(row.state)) return "active"
    if (!isFiniteNum(row.ended)) return "unbucketed"
    if (row.ended >= windowStart && row.ended <= windowEnd) return "in-window"
    return "outside"
  }

  const buckets: OverviewBucket[] = Array.from({ length: winCfg.buckets }, (_, i) => {
    const start = windowStart + i * winCfg.bucketMs
    const end = i === winCfg.buckets - 1 ? windowEnd : start + winCfg.bucketMs
    return {
      index: i,
      start,
      end,
      label: formatBucketLabel(start, filters.window),
      completed: 0,
      failed: 0,
      lost: 0,
      stopped: 0,
      total: 0,
    }
  })

  const counts = emptyCounts()
  const serverMap = new Map<string, DistributionItem>()
  const modelMap = new Map<string, DistributionItem>()
  const roleMap = new Map<string, DistributionItem>()
  const failureMap = new Map<string, FailureCause>()
  const usageMap = new Map<string, { label: string; unit: string; total: number; entries: number; rowIds: Set<string> }>()

  let unbucketedOutcomes = 0
  let rowsMissingStart = 0
  let rowsMissingServer = 0
  let rowsMissingModel = 0
  let rowsWithUsage = 0
  let rowsWithoutUsage = 0
  let elapsedSum = 0
  let elapsedMax: number | null = null
  let elapsedMeasured = 0
  let elapsedMissing = 0

  const scopedRows: OverviewRowView[] = []
  let earlierInWeek = false

  for (const row of allRows) {
    if (!matchesFacets(row)) continue
    const placement = inWindowOrActive(row)
    if (placement === "outside") {
      if (isFiniteNum(row.ended) && row.ended < windowStart && row.ended >= now - WINDOW_CONFIG["7d"].ms) {
        earlierInWeek = true
      }
      continue
    }
    if (placement === "unbucketed") {
      unbucketedOutcomes += 1
    }

    counts[row.state] += 1

    const serverKey = keyOfNullable(row.server)
    const modelKey = keyOfNullable(row.model)
    const rLabel = roleLabel(row.role)
    const rKey = rLabel.toLowerCase()
    const providerLabel = typeof row.provider === "string" && row.provider.trim() ? row.provider.trim() : null

    if (serverKey === UNKNOWN_KEY) rowsMissingServer += 1
    if (modelKey === UNKNOWN_KEY) rowsMissingModel += 1
    if (!isFiniteNum(row.started)) rowsMissingStart += 1

    addDistribution(serverMap, serverKey, labelOfKey(serverKey), row.state, { unknown: serverKey === UNKNOWN_KEY })
    addDistribution(modelMap, modelKey, labelOfKey(modelKey), row.state, {
      unknown: modelKey === UNKNOWN_KEY,
      provider: providerLabel,
    })
    addDistribution(roleMap, rKey, rLabel, row.state)

    if (placement === "in-window" && isFiniteNum(row.ended)) {
      const idx = Math.min(
        winCfg.buckets - 1,
        Math.max(0, Math.floor((row.ended - windowStart) / winCfg.bucketMs)),
      )
      const bucket = buckets[idx]!
      if (row.state === "completed") bucket.completed += 1
      else if (row.state === "failed") bucket.failed += 1
      else if (row.state === "lost") bucket.lost += 1
      else if (row.state === "stopped") bucket.stopped += 1
      bucket.total += 1
    }

    if (row.state === "failed") {
      const rawReason = typeof row.reason === "string" ? row.reason.trim() : ""
      const key = rawReason ? rawReason.toLowerCase() : UNKNOWN_KEY
      const prev = failureMap.get(key)
      if (prev) prev.count += 1
      else failureMap.set(key, { reason: rawReason || "Unknown reason", ...(rawReason ? {} : { unknown: true }), count: 1 })
    }

    const usageList = Array.isArray(row.usage) ? row.usage : []
    let rowHasValidUsage = false
    for (const u of usageList) {
      if (!u || !isFiniteNum(u.value)) continue
      const label = typeof u.label === "string" ? u.label.trim() : ""
      const unit = typeof u.unit === "string" ? u.unit.trim() : ""
      if (!label || !unit) continue
      rowHasValidUsage = true
      const key = `${label.toLowerCase()}\0${unit.toLowerCase()}`
      let agg = usageMap.get(key)
      if (!agg) {
        agg = { label, unit, total: 0, entries: 0, rowIds: new Set() }
        usageMap.set(key, agg)
      }
      agg.total += u.value
      agg.entries += 1
      agg.rowIds.add(row.id)
    }
    if (rowHasValidUsage) rowsWithUsage += 1
    else rowsWithoutUsage += 1

    const elapsedMs = rowElapsedMs(row, now)
    if (row.state !== "waiting") {
      if (elapsedMs !== null) {
        elapsedMeasured += 1
        elapsedSum += elapsedMs
        if (elapsedMax === null || elapsedMs > elapsedMax) elapsedMax = elapsedMs
      } else {
        elapsedMissing += 1
      }
    }

    scopedRows.push({
      ...row,
      roleLabel: rLabel,
      elapsedMs,
      modelKey,
      serverKey,
      providerLabel,
    })
  }

  const filteredRows = sortRows(
    filters.status ? scopedRows.filter(r => r.state === filters.status) : scopedRows,
  )

  const totalRows = OVERVIEW_STATES.reduce((acc, s) => acc + counts[s], 0)
  const runCount = totalRows - counts.waiting
  const outcomeDenominator = counts.completed + counts.failed
  const successRate = outcomeDenominator > 0 ? counts.completed / outcomeDenominator : null

  const failures = [...failureMap.values()].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    return a.reason.localeCompare(b.reason)
  })

  const usage: UsageTotal[] = [...usageMap.entries()]
    .map(([key, agg]) => ({
      key,
      label: agg.label,
      unit: agg.unit,
      total: agg.total,
      entries: agg.entries,
      rows: agg.rowIds.size,
    }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.unit.localeCompare(b.unit))

  const servers = summarizeServers(snapshot.servers ?? [], filters.server, now)
  const staleServers = servers.filter(s => s.status === "stale").length
  const offlineServers = servers.filter(s => s.status === "offline").length
  const unavailableServers = servers.filter(s => s.status === "unavailable").length

  const viewState: OverviewSummary["viewState"] =
    allRows.length === 0
      ? "empty"
      : filteredRows.length === 0
        ? "filtered-empty"
        : "ready"

  return {
    viewState,
    earlierInWeek,
    window: { id: filters.window, label: winCfg.label, start: windowStart, end: windowEnd, bucketMs: winCfg.bucketMs },
    counts,
    totalRows,
    runCount,
    outcomeDenominator,
    successRate,
    buckets,
    byServer: sortDistribution(serverMap),
    byModel: sortDistribution(modelMap),
    byRole: sortDistribution(roleMap),
    failures,
    usage,
    servers,
    elapsed: {
      avgMs: elapsedMeasured > 0 ? elapsedSum / elapsedMeasured : null,
      maxMs: elapsedMax,
      measured: elapsedMeasured,
      missing: elapsedMissing,
    },
    rows: filteredRows,
    options: {
      projects: [...projectSet].sort((a, b) => a.localeCompare(b)),
      models: [...modelKeys]
        .map(key => ({ key, label: labelOfKey(key) }))
        .sort((a, b) => (a.key === UNKNOWN_KEY ? 1 : b.key === UNKNOWN_KEY ? -1 : a.label.localeCompare(b.label))),
      servers: [...serverKeys]
        .map(key => ({ key, label: labelOfKey(key) }))
        .sort((a, b) => (a.key === UNKNOWN_KEY ? 1 : b.key === UNKNOWN_KEY ? -1 : a.label.localeCompare(b.label))),
    },
    coverage: {
      partial: !!snapshot.partial,
      snapshotAt: isFiniteNum(snapshot.at) ? snapshot.at : 0,
      totalKnownRows: allRows.length,
      unbucketedOutcomes,
      rowsMissingStart,
      rowsMissingServer,
      rowsMissingModel,
      rowsWithUsage,
      rowsWithoutUsage,
      staleServers,
      offlineServers,
      unavailableServers,
    },
  }
}

export function formatUsageValue(value: number, unit: string): string {
  if (!Number.isFinite(value)) return "—"
  const rounded = Math.abs(value) >= 100 || Number.isInteger(value)
    ? Math.round(value).toLocaleString("en-US")
    : value.toLocaleString("en-US", { maximumFractionDigits: 2 })
  return `${rounded} ${unit}`
}
