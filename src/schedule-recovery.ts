import { recoveryLimit as limit, recoveryTime } from "./recovery-time.ts"
import { all, get, save } from "./store.ts"
import type { Routine, ScheduleId } from "./types.ts"

export type Launch = Required<Pick<Routine, "slot" | "manual" | "restartAttempt">>
  & Pick<Routine, "routineModel" | "routineLaunch">
export const original = (slot: number, manual = false): Launch => ({ slot, manual, restartAttempt: 0 })
const schedules = { tidy: "memory", improve: "learn", threads: "threads" } as const

// Older runs have no identity. Only claim a timed slot if it was active at launch.
function identity(r: Routine, id: ScheduleId): Launch {
  const s = get("schedule", id)
  const timed = s?.on && s.slot !== undefined && s.slot <= r.at && (s.next === undefined || r.at < s.next)
    && (!r.project || get("project", r.project)?.care !== false)
  const manual = r.manual ?? !timed
  return { ...(id !== "threads" && { routineModel: r.routineModel, routineLaunch: r.routineLaunch }),
    slot: r.slot ?? (manual ? r.at : s?.slot ?? r.at), manual, restartAttempt: r.restartAttempt ?? 0 }
}

export function interrupt(r: Routine, now: number, pausedForDeploy = false) {
  if (r.kind === "fresh" || get("routine", r.id) !== r || r.state !== "running") return
  const id = schedules[r.kind]
  const launch = identity(r, id)
  const exhausted = !pausedForDeploy && launch.restartAttempt >= limit
  const why = pausedForDeploy ? "Paused for an Ichor update." : "Ichor restarted during this run."
  const saved = save("routine", {
    ...r, ...launch, why, ended: Math.max(now, r.at),
    state: exhausted ? "failed" : "interrupted",
    pausedForDeploy: pausedForDeploy ? true : undefined,
    retryAt: exhausted ? undefined : r.retryAt ?? now + (pausedForDeploy ? 10_000 : 60_000),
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
  const history = all("routine").filter(r => !r.lifecyclePending && r.project === project && r.kind === kind)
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
export function* recoveryCandidates(): Generator<Recovery> {
  const latest = new Map<string, Routine>()
  const successes = new Map<string, number>()
  const history = all("routine").filter(r => !r.lifecyclePending)
  const resumed = new Set(history.flatMap(r => r.kind === "threads" && r.resumes ? [r.resumes] : []))
  let newestTimed = -1
  for (const r of history) {
    if (r.kind === "threads") {
      if (r.manual === false) newestTimed = Math.max(newestTimed, r.slot ?? r.at)
      if (resumed.has(r.id)) continue
    }
    const group = r.kind + "/" + r.project
    if (r.state === "done" || r.state === "undone") {
      successes.set(group, Math.max(successes.get(group) ?? 0, r.at))
    }
    const key = group + "/" + (r.slot ?? r.at)
    const prev = latest.get(key)
    if (!prev || r.at >= prev.at) latest.set(key, r)
  }
  for (const r of latest.values()) {
    if (r.kind === "fresh" || (r.state !== "interrupted" && r.state !== "failed")) continue
    const group = r.kind + "/" + r.project
    if ((successes.get(group) ?? -1) > r.at) continue
    const id = schedules[r.kind]
    const launch = identity(r, id)
    // A later timed pass has already claimed the clock. A failed Run now does not cancel a wait.
    if (id === "threads" && !launch.manual && launch.slot < newestTimed) continue
    const project = id === "threads" ? undefined : get("project", r.project)
    const due = recoveryTime(r, history, get("schedule", id), project, launch)
    if (due === undefined) continue
    yield { source: r, id, launch: { ...launch, restartAttempt: launch.restartAttempt + (r.pausedForDeploy ? 0 : 1) }, due }
  }
}

export function recoveries(): Recovery[] {
  const waiting = new Map<string, Recovery>()
  for (const job of recoveryCandidates()) {
    const group = job.source.kind + "/" + job.source.project
    const other = waiting.get(group)
    if (!other || job.due < other.due) waiting.set(group, job)
  }
  return [...waiting.values()]
}
