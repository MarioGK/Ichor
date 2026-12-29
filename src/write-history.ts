import type { resetDetail, WriteRoute } from "./write-recovery.ts"

/** Volatile, bounded operator diagnostics. No payload, key, URL or exception is retained. */
export type WritePhase = "read" | "create" | "replace" | "delete" | "check"
type Counters = { count: number; failed: number; totalMs: number; maxMs: number }
type Incident = {
  startedAt: number
  recoveredAt?: number
  peakPending: number
  longestMs: number
  mostAttempts: number
  failures: Record<string, number>
  lastReset?: ReturnType<typeof resetDetail> & { at: number; attempt: number; phase: WritePhase }
}
const LIMIT = 16

export type Recovery = { incident: number; elapsedMs: number; peakPending: number; mostAttempts: number }

export function writeHistory() {
  const operations: Partial<Record<WritePhase, Counters>> = {}
  const incidents: Incident[] = []
  const routes: Partial<Record<WriteRoute, { count: number; failed: number }>> = {}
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
      if (reset) active.lastReset = { ...reset, at: end, attempt, phase }
      const label = phase + ":" + failure
      active.failures[label] = (active.failures[label] ?? 0) + 1
    },
    recovered(at: number) {
      if (!active) return
      active.recoveredAt = Math.max(active.startedAt, at)
      const { startedAt, recoveredAt, peakPending, mostAttempts } = active
      active = undefined
      return { incident: totalIncidents, elapsedMs: recoveredAt - startedAt, peakPending, mostAttempts } satisfies Recovery
    },
    snapshot() { return structuredClone({ operations, routes, totalIncidents, incidents }) },
  }
}
