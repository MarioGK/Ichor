import { all, get, save } from "./store.ts"
import type { Routine, ScheduleId } from "./types.ts"

export type Launch = Required<Pick<Routine, "slot" | "manual" | "restartAttempt">>
export const original = (slot: number, manual = false): Launch => ({ slot, manual, restartAttempt: 0 })
const limit = 3
const schedules = { tidy: "memory", improve: "learn", threads: "threads" } as const

// Older runs have no identity. Only claim a timed slot if it was active at launch.
function identity(r: Routine, id: ScheduleId): Launch {
  const s = get("schedule", id)
  const timed = s?.on && s.slot !== undefined && s.slot <= r.at && (s.next === undefined || r.at < s.next)
    && (!r.project || get("project", r.project)?.care !== false)
  const manual = r.manual ?? !timed
  return { slot: r.slot ?? (manual ? r.at : s?.slot ?? r.at), manual, restartAttempt: r.restartAttempt ?? 0 }
}

export function interrupt(r: Routine, now: number) {
  if (r.kind === "fresh") return
  const id = schedules[r.kind]
  const launch = identity(r, id)
  const exhausted = launch.restartAttempt >= limit
  const why = "Ichor restarted during this run."
  const saved = save("routine", {
    ...r, ...launch, why, ended: Math.max(now, r.at),
    state: exhausted ? "failed" : "interrupted",
    retryAt: exhausted ? undefined : r.retryAt ?? now + 60_000,
  })
  reportRestart(saved)
}

/** These runs lost the scheduler callback when the process stopped. */
export function reportRestart(r: Routine) {
  if (r.kind === "fresh" || r.state === "running") return
  const s = get("schedule", schedules[r.kind])
  const last = r.ended ?? r.at
  if (!s || (s.last ?? 0) > last) return
  const said = r.state === "failed" ? `Failed: ${r.why ?? "The run failed."}`
    : r.state === "interrupted" ? r.why
    : r.changes?.join("; ") || r.why || (r.kind === "improve" ? "Nothing new to learn." : "Nothing had to change.")
  save("schedule", { ...s, last, said: said?.slice(0, 200) })
}

export function slotStatus(project: string, kind: Routine["kind"], slot: number) {
  const history = all("routine").filter(r => r.project === project && r.kind === kind)
  if (history.some(r => r.state === "running")) return "running"
  // Run now still satisfies a due slot. Recovering an earlier slot never uses the new one's budget.
  const inSlot = history.filter(r => (r.slot ?? r.at) >= slot)
  if (inSlot.some(r => r.state === "done" || r.state === "undone")) return "done"
  const failed = inSlot.filter(r => r.state === "failed")
  if (failed.length >= 2 || failed.some(r => (r.restartAttempt ?? 0) >= limit)) return "gave-up"
  if (inSlot.some(r => r.state === "interrupted")) return "recovering"
  return failed.length ? "retry" : "pending"
}

export type Recovery = { source: Routine; id: ScheduleId; launch: Launch; due: number }

/** Each slot has one owner. A later success in the same workspace also settles older waits. */
export function recoveries(): Recovery[] {
  const latest = new Map<string, Routine>()
  const successes = new Map<string, number>()
  const history = all("routine")
  for (const r of history) {
    const group = r.kind + "/" + r.project
    if (r.state === "done" || r.state === "undone") {
      successes.set(group, Math.max(successes.get(group) ?? 0, r.at))
    }
    const key = group + "/" + (r.slot ?? r.at)
    const prev = latest.get(key)
    if (!prev || r.at >= prev.at) latest.set(key, r)
  }
  const waiting = new Map<string, Recovery>()
  for (const r of latest.values()) {
    if (r.kind === "fresh" || (r.state !== "interrupted" && r.state !== "failed")) continue
    const group = r.kind + "/" + r.project
    if ((successes.get(group) ?? -1) > r.at) continue
    const id = schedules[r.kind]
    const launch = identity(r, id)
    if (launch.restartAttempt >= limit) continue
    const s = get("schedule", id)
    if (!launch.manual && (!s?.on || s.from > launch.slot)) continue
    if (id !== "threads") {
      const p = get("project", r.project)
      if (!p || p.archived || (!launch.manual && p.care === false)) continue
    }
    let due = r.retryAt ?? r.ended ?? r.at
    if (r.state === "failed") {
      // A genuine failure during recovery still has the ordinary single retry, within the cap.
      if (!launch.restartAttempt) continue
      const failures = history.filter(x => x.kind === r.kind && x.project === r.project
        && x.state === "failed" && (x.slot ?? x.at) === launch.slot)
      if (failures.length > 1) continue
      due += 5 * 60_000
    }
    const other = waiting.get(group)
    if (!other || due < other.due) {
      waiting.set(group, { source: r, id, launch: { ...launch, restartAttempt: launch.restartAttempt + 1 }, due })
    }
  }
  return [...waiting.values()]
}
