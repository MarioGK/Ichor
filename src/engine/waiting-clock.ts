/** The one-hour budget can pause for a prerequisite only while no agent is working. */
import type { Clock } from "../clock.ts"
import { buildsOnNumbers } from "../first.ts"
import { namedBlockers } from "../line.ts"
import { reviewDecision } from "../review-only.ts"
import { seraphRuns } from "../seraphim.ts"
import { all } from "../store.ts"
import { hasBegun, type Kept, type KeptTask } from "./kept.ts"

export function idleForPrerequisite(q: Kept, tasks: readonly KeptTask[]) {
  return !q.small && !q.workerStart && (!q.leader || !!q.leader.ended) && (!q.judge || !!q.judge.ended)
    && !seraphRuns(q).some(r => !r.ended)
    && !tasks.some(t => t.workerStart || t.state === "running" || (t.run && !t.run.ended) || (t.check && !t.check.ended))
}

/** A stale behind list is not a hold. Match the actual admission criteria.
 * Once admitted, ongoing builders can continue despite a historical wait. */
export function queuedForPrerequisite(q: Kept, tasks: KeptTask[]) {
  if (!q.behind?.length || q.anyway) return false
  if (!q.resuming && (q.state !== "working" || q.began !== undefined || hasBegun(q, tasks))) return false
  const candidate: Kept & { buildsOn?: number[] } = { ...q, buildsOn: reviewDecision(q, tasks) ? [] : buildsOnNumbers(q) }
  return namedBlockers(candidate, all("quest")).length > 0
}

// Older snapshots kept the start of a named wait, even when the quest clock
// didn't record it. Never infer a hold from a generic "waits" event alone.
function waitStart(q: Kept, now: number) {
  if (!q.behind?.length) return now
  const event = q.events?.findLast(e => ["waits", "on", "leader", "begun", "check", "judge", "done", "again", "lost", "stuck", "resumed", "large"].includes(e.what))
  if (event && (event.what !== "waits" || event.cause !== "quest")) return now
  const since = q.wait?.cause === "quest" && q.wait.key.startsWith("behind:") ? q.wait.at : event?.at
  return since !== undefined && since <= now ? since : now
}

/** Preserve elapsed work, retries and the original clock identity across a restart.
 * Replacing one prerequisite with another keeps the same uninterrupted interval. */
export function prerequisiteTime(q: Kept, blocked: boolean, now = Date.now()): Clock | undefined {
  const clock = q.clock
  if (!clock) return
  const periods = clock.prerequisites ?? []
  const last = periods.at(-1)
  const open = last && last.to === undefined
  if (blocked) {
    if (open) return
    const from = Math.max(clock.from, last?.to ?? clock.from, waitStart(q, now))
    return { ...clock, held: true, prerequisites: [...periods, { from }] }
  }
  if (!open && !clock.held) return
  const { held, ...resumed } = clock
  if (!last || last.to !== undefined) {
    const from = Math.max(clock.from, waitStart(q, now))
    return from < now ? { ...resumed, prerequisites: [...periods, { from, to: now }] } : resumed
  }
  return { ...resumed, prerequisites: [...periods.slice(0, -1), { from: last.from, to: Math.max(last.from, now) }] }
}

/** Admission runs even while a resuming quest skips the ordinary engine step. */
export function resumeClock(q: Kept, now: number) {
  const clock = prerequisiteTime(q, false, now)
  return clock ? { clock } : {}
}
