import type { Quest } from "../src/types.ts"
import { intervals, type Cause } from "./eta-intervals.ts"
import type { AuditRow } from "./eta-outcomes.ts"

type Repair = { cause: string, n: number }
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

function empty() {
  return { elapsedMs: 0, prePromiseMs: 0, promiseMs: 0, unscoredMs: 0, midOverrunMs: 0, highOverrunMs: 0 }
}
type Times = ReturnType<typeof empty>

function add(total: Times, part: Times) {
  for (const key of Object.keys(part) as (keyof Times)[]) total[key] += part[key]
}

function reconcile(row: AuditRow, quest?: Quest) {
  const { id, at, endAt, startAt, evidence, outcome, finish, unfinished } = row
  const started = evidence !== "missing" && outcome !== "invalid" && outcome !== "pending"
    && startAt !== undefined && at <= startAt && startAt <= endAt
  const totals = empty()
  const causes = new Map<Cause, Times>()
  for (const { from, to, cause } of intervals(quest?.events ?? [], at, endAt)) {
    const part = empty()
    part.elapsedMs = to - from
    if (started) {
      const start = Math.max(from, startAt)
      part.promiseMs = Math.max(0, to - start)
      part.prePromiseMs = part.elapsedMs - part.promiseMs
      // Overruns are overlapping subsets of promise time, never additional elapsed time.
      const beyond = (due?: number) => due !== undefined && Number.isFinite(due) && due >= startAt
        ? Math.max(0, to - Math.max(start, due)) : 0
      part.midOverrunMs = beyond(row.midDueAt)
      part.highOverrunMs = beyond(row.highDueAt)
    } else part.unscoredMs = part.elapsedMs
    const times = causes.get(cause) ?? empty()
    add(times, part)
    causes.set(cause, times)
    add(totals, part)
  }
  return {
    id, at, endAt, evidence, outcome, finish, unfinished, ...totals,
    causes: Array.from(causes, ([cause, times]) => ({ cause, ...times })),
  }
}

type Window = ReturnType<typeof reconcile>

function rank(windows: Window[], links: Map<string, Set<number>>) {
  const counts = () => ({ ...empty(), quests: 0, midOverrunQuests: 0, highOverrunQuests: 0 })
  const totals = new Map<Cause, ReturnType<typeof counts>>()
  for (const window of windows) {
    for (const { cause, ...times } of window.causes) {
      const total = totals.get(cause) ?? counts()
      add(total, times)
      total.quests++
      if (times.midOverrunMs > 0) total.midOverrunQuests++
      if (times.highOverrunMs > 0) total.highOverrunQuests++
      totals.set(cause, total)
    }
  }
  const entries = Array.from(totals, ([cause, total]) => ({
    cause, ...total, repairs: [...(links.get(cause) ?? [])].sort((a, b) => a - b),
  }))
  return {
    quests: windows.length,
    byElapsed: [...entries].sort((a, b) => b.elapsedMs - a.elapsedMs || compare(a.cause, b.cause)),
    byFrequency: entries.sort((a, b) => b.quests - a.quests || compare(a.cause, b.cause)),
  }
}

/** Rows define the audit population. A missing event log still contributes unknown time.
 * Evidence cohorts partition all rows. Unfinished is a cross-cutting subset. */
export function rankDelays(quests: readonly Quest[], rows: readonly AuditRow[], repairs: readonly Repair[]) {
  const history = new Map(quests.map(q => [q.id, q]))
  const unique = new Map(rows.map(row => [row.id, row]))
  const windows = [...unique.values()].sort((a, b) => compare(a.id, b.id))
    .map(row => reconcile(row, history.get(row.id)))

  const supported = new Set<string>()
  for (const window of windows) {
    for (const { cause } of window.causes) if (cause !== "unknown") supported.add(cause)
  }
  const links = new Map<string, Set<number>>()
  // Report input positions so unrecognized free text cannot leak into the audit.
  const unsupportedRepairIndexes: number[] = []
  repairs.forEach(({ cause, n }, index) => {
    if (!supported.has(cause) || !Number.isSafeInteger(n) || n <= 0) {
      unsupportedRepairIndexes.push(index)
      return
    }
    const numbers = links.get(cause) ?? new Set<number>()
    links.set(cause, numbers.add(n))
  })

  const cohort = (evidence: AuditRow["evidence"]) => rank(windows.filter(w => w.evidence === evidence), links)
  const rankings = {
    all: rank(windows, links),
    observed: cohort("observed"),
    reconstructed: cohort("reconstructed"),
    missing: cohort("missing"),
    unfinished: rank(windows.filter(w => w.unfinished), links),
    unsupportedRepairIndexes,
    interpretation: "Elapsed time attributed to activity. Repair links do not prove avoidable delay.",
  }
  return { rankings, windows }
}
