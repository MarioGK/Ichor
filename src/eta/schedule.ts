import type { KeptTask } from "../engine/kept.ts"
import { readyTasks } from "../engine/ready-tasks.ts"
import type { Quest, Task } from "../types.ts"
import { MINUTE, openWaitOf, type Forecast } from "./types.ts"

export type Range = Record<"lo" | "mid" | "hi", number>

export type Admission = Range & { occupied?: Range[] }

function providerDeadline(t: Task, now: number): number {
  const recovery = (t as KeptTask).providerRecovery
  const retry = recovery?.phase === "waiting" && recovery.started <= now &&
    t.run && recovery.thread === t.run.thread && recovery.started === t.run.started ? recovery.retryAt : undefined
  return retry !== undefined && Number.isFinite(retry) ? retry : 0
}

export function ownerCondition(q: Quest) {
  return q.state === "asking" || q.state === "push?" || !!q.wants || q.wait?.owner || openWaitOf(q).cause === "owner"
}

export function queueSince(q: Quest, now: number) {
  const wait = q.wait ?? openWaitOf(q)
  if (wait.cause !== "room" || wait.at === undefined || wait.at > now) return
  if ("key" in wait && wait.key !== "place" && wait.key !== "server:full") return
  return wait.at
}

export function capacity(f: Forecast, tasks: readonly Task[]) {
  if (f.estimationVersion === "baseline") return 2
  const running = tasks.filter(t => t.state === "running").length
  if (f.freeSlots !== undefined && f.freeSlots + running > 0) return Math.min(f.slots ?? Infinity, f.freeSlots + running)
  return f.slots ?? Math.max(2, running)
}

// Event simulation in minutes. Running turns already occupy their workers.
// A retry releases a waiting task, independently of its predecessors and the
// quest's admission time. A failed poll of a live turn only delays observing it.
export function schedule(
  open: readonly Task[], durations: ReadonlyMap<number, Range>, slots: number,
  now: number, field: keyof Range, gate?: Admission, retryUntil = 0,
): number | undefined {
  const admission = gate?.[field] ?? 0
  const occupied = gate?.occupied?.map(worker => worker[field] - admission) ?? []
  const jobs = open.map(t => ({
    n: t.n, state: (t.state === "running" ? "running" : "waiting") as Task["state"],
    after: [...new Set([...t.after, ...(t.held ?? []).map(h => h.n)])].filter(n => durations.has(n)),
    poll: Math.max(0, (Math.max(retryUntil, Number.isFinite(t.stepFails?.until) ? t.stepFails!.until : 0) - now) / MINUTE - admission),
    provider: Math.max(0, (providerDeadline(t, now) - now) / MINUTE - admission),
    duration: durations.get(t.n)![field], end: Infinity,
  })).sort((a, b) => a.n - b.n)
  for (const job of jobs) if (job.state === "running") job.end = Math.max(job.poll, job.provider + job.duration)
  const limit = Math.max(1, Math.floor(slots))
  let clock = 0
  for (;;) {
    for (const job of jobs) if (job.end <= clock) job.state = "done"
    if (jobs.every(j => j.state === "done")) return clock
    let available = limit - jobs.filter(j => j.state === "running").length
    let next = Infinity
    for (const end of occupied) if (end > clock) {
      available--
      next = Math.min(next, end)
    }
    for (const job of readyTasks(jobs)) {
      if (available <= 0) break
      const release = Math.max(job.poll, job.provider)
      if (release > clock) {
        next = Math.min(next, release)
        continue
      }
      job.state = "running"
      job.end = clock + job.duration
      available--
    }
    for (const job of jobs) if (job.state === "running") next = Math.min(next, job.end)
    if (!Number.isFinite(next)) return undefined // malformed cycle, retain the old bounded fallback
    clock = next
  }
}
