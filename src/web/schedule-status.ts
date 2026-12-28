import { recoveryTime } from "../recovery-time.ts"
import type { Project, Routine, Schedule, ScheduleId } from "../types.ts"

export const scheduleKinds = { memory: "tidy", learn: "improve", threads: "threads" } as const
export function interruptedReason(r: Routine) {
  return r.why || (r.pausedForDeploy ? "Paused for an Ichor update." : "Ichor restarted during this run.")
}

function resultAt(r: Routine) {
  return r.ended ?? r.run?.ended ?? r.at
}

function describe(r: Routine) {
  if (r.state === "interrupted") return interruptedReason(r)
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
  const workspaceWait = schedule?.on === true && Object.entries(schedule?.places ?? {}).some(([pid, place]) =>
    place.waits && active(pid) && byId.get(pid)?.care !== false,
  )
  let latest: Routine | undefined
  let running = false
  let recovering = false
  const byWorkspace = new Map<string, Routine>()
  const busyWorkspaces = new Set<string>()
  for (const r of routines) {
    if (r.lifecyclePending || r.kind !== scheduleKinds[id] || !active(r.project)) continue
    if (r.state === "running") {
      running = true
      busyWorkspaces.add(r.project)
      if (r.restartAttempt) recovering = true
    } else {
      const ended = resultAt(r)
      const previous = byWorkspace.get(r.project)
      if (!previous || ended > resultAt(previous) || (ended === resultAt(previous) && r.at > previous.at)) {
        byWorkspace.set(r.project, r)
      }
      if (!latest || ended > resultAt(latest) || (ended === resultAt(latest) && r.at > latest.at)) latest = r
    }
  }

  const paused = schedule?.on === false
  const result = latest && (paused ? !!latest.manual : resultAt(latest) >= (schedule?.last ?? 0)) ? latest : undefined
  const retryAt = result && !running
    ? recoveryTime(result, routines, schedule, byId.get(result.project)) : undefined
  const pending = recovering || retryAt !== undefined
  const summary = pending ? undefined : result ? describe(result) : paused ? undefined : schedule?.said
  const failed = !pending && (result
    ? result.state === "failed" || result.state === "interrupted"
    : !!summary?.startsWith("Failed"))
  // A successful run in one workspace should not hide another workspace's failure.
  const workspaceFailures = id === "threads" ? [] : [...byWorkspace.values()].filter(r =>
    (!paused || !!r.manual) && !busyWorkspaces.has(r.project) && (r.state === "failed" || r.state === "interrupted")
    && recoveryTime(r, routines, schedule, byId.get(r.project)) === undefined,
  ).map(r => ({ id: r.project, name: byId.get(r.project)?.name ?? r.project, reason: describe(r) }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const retryReason = result?.state === "interrupted" ? interruptedReason(result)
    : result?.why || "The last try did not finish."
  return { running, failed, workspaceWait, workspaceFailures, retryAt, retryReason, summary, lastAt: result ? resultAt(result) : paused ? undefined : schedule?.last }
}
