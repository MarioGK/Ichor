import { recoveryTime } from "../recovery-time.ts"
import type { Project, Routine, Schedule, ScheduleId } from "../types.ts"

export const scheduleKinds = { memory: "tidy", learn: "improve", threads: "threads" } as const
export const interruptedReason = "Ichor restarted during this run."

function resultAt(r: Routine) {
  return r.ended ?? r.run?.ended ?? r.at
}

function describe(r: Routine) {
  if (r.state === "interrupted") return interruptedReason
  if (r.state === "failed") return r.why ? `Failed: ${r.why}` : "Failed."
  if (r.state === "undone") return "Taken back."
  return r.changes?.join("; ") || r.why || "Nothing had to change."
}

// An attached agent can finish after a more recently started run. The schedule
// summary is only a snapshot and may never have heard about that completion.
export function scheduleStatus(
  id: ScheduleId,
  schedule: Schedule | undefined,
  routines: readonly Routine[],
  projects: readonly Project[],
) {
  const byId = new Map(projects.map(p => [p.id, p]))
  const active = (pid: string) => !pid || !byId.get(pid)?.archived
  const workspaceWait = Object.entries(schedule?.places ?? {}).some(([pid, place]) =>
    place.waits && active(pid) && byId.get(pid)?.care !== false,
  )
  let latest: Routine | undefined
  let running = false
  let recovering = false
  for (const r of routines) {
    if (r.kind !== scheduleKinds[id] || !active(r.project)) continue
    if (r.state === "running") {
      running = true
      if (r.restartAttempt) recovering = true
    } else if (!latest || resultAt(r) > resultAt(latest) ||
      (resultAt(r) === resultAt(latest) && r.at > latest.at)) {
      latest = r
    }
  }

  const result = latest && resultAt(latest) >= (schedule?.last ?? 0) ? latest : undefined
  const retryAt = result && !running
    ? recoveryTime(result, routines, schedule, byId.get(result.project)) : undefined
  const pending = recovering || retryAt !== undefined
  const summary = pending ? undefined : result ? describe(result) : schedule?.said
  const failed = !pending && (result ? result.state === "failed" : !!summary?.startsWith("Failed"))
  const retryReason = result?.state === "failed" ? result.why || "The last try did not finish." : interruptedReason
  return { running, failed, workspaceWait, retryAt, retryReason, summary, lastAt: result ? resultAt(result) : schedule?.last }
}
