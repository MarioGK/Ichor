import type { resetDetail, WriteRoute } from "./write-recovery.ts"

/** Volatile, bounded operator diagnostics. No payload, key, URL or exception is retained. */
export type WritePhase = "read" | "create" | "replace" | "delete" | "check"
type Counters = { count: number; failed: number; totalMs: number; maxMs: number }
type ResetEntry = ReturnType<typeof resetDetail> & { at: number; attempt: number; phase: WritePhase; incident: number }
type Incident = {
  startedAt: number
  recoveredAt?: number
  peakPending: number
  longestMs: number
  mostAttempts: number
  failures: Record<string, number>
  lastReset?: ResetEntry
}
const LIMIT = 16
const RESET_LIMIT = 16
const SUMMARY_LIMIT = 6

export type Recovery = {
  incident: number
  elapsedMs: number
  peakPending: number
  mostAttempts: number
  failures: Record<string, number>
}

/** A short, bounded and content-free summary for service logs. */
export function failureSummary(failures: Record<string, number>, limit = SUMMARY_LIMIT) {
  const entries = Object.entries(failures).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  if (!entries.length) return "none"
  const head = entries.slice(0, limit).map(([label, count]) => `${label}=${count}`).join(",")
  return entries.length > limit ? `${head},+${entries.length - limit}more` : head
}

export function writeHistory() {
  const operations: Partial<Record<WritePhase, Counters>> = {}
  const incidents: Incident[] = []
  const routes: Partial<Record<WriteRoute, { count: number; failed: number }>> = {}
  // Cumulative counters across every incident since this process started.
  const failures: Record<string, number> = {}
  const resets = {
    count: 0,
    byRoute: {} as Partial<Record<WriteRoute, number>>,
    recent: [] as ResetEntry[],
  }
  let totalIncidents = 0
  let active: Incident | undefined
  return {
    request(phase: WritePhase, start: number, end: number, pending: number, attempt: number, failure?: string,
      route?: WriteRoute, reset?: ReturnType<typeof resetDetail>) {
      if (route) {
        const counter = routes[route] ??= { count: 0, failed: 0 }
        counter.count++
        if (failure) counter.failed++
      }
      const result = operations[phase] ??= { count: 0, failed: 0, totalMs: 0, maxMs: 0 }
      const ms = Math.max(0, Math.round(end - start))
      result.count++
      result.totalMs += ms
      result.maxMs = Math.max(ms, result.maxMs)
      if (active) active.peakPending = Math.max(active.peakPending, pending)
      if (!failure) return
      result.failed++
      if (!active) {
        totalIncidents++
        active = { startedAt: end, peakPending: pending, longestMs: 0, mostAttempts: 0, failures: {} }
        if (incidents.length === LIMIT) incidents.shift()
        incidents.push(active)
      }
      active.longestMs = Math.max(active.longestMs, ms)
      active.mostAttempts = Math.max(active.mostAttempts, attempt)
      const label = phase + ":" + failure
      failures[label] = (failures[label] ?? 0) + 1
      active.failures[label] = (active.failures[label] ?? 0) + 1
      if (reset) {
        const entry = { ...reset, at: end, attempt, phase, incident: totalIncidents } satisfies ResetEntry
        active.lastReset = entry
        resets.count++
        if (entry.route) resets.byRoute[entry.route] = (resets.byRoute[entry.route] ?? 0) + 1
        resets.recent.push(entry)
        if (resets.recent.length > RESET_LIMIT) resets.recent.shift()
      }
    },
    recovered(at: number) {
      if (!active) return
      active.recoveredAt = Math.max(active.startedAt, at)
      const { startedAt, recoveredAt, peakPending, mostAttempts, failures: seen } = active
      active = undefined
      return { incident: totalIncidents, elapsedMs: recoveredAt - startedAt, peakPending, mostAttempts,
        failures: { ...seen } } satisfies Recovery
    },
    snapshot() { return structuredClone({ operations, routes, failures, resets, totalIncidents, incidents }) },
  }
}
