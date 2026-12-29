/** A historical task save could lag behind the quest across a restart.
 * Use the recorded completion time for activity only. Never write a run,
 * release a checkout, grant proof or complete a quest from this projection. */
import type { Kept, KeptTask } from "../engine/kept.ts"
import { all, get } from "../store.ts"
import type { Task } from "../types.ts"

const timestamp = (value?: number): value is number => value !== undefined && Number.isSafeInteger(value) && value > 0

export function activityTask(q: Kept | undefined, task: Task): Task {
  if (!q || q.state !== "delivered" || !q.closed || !q.cleaned || q.id !== task.quest ||
      task.state !== "running" || !task.run || task.run.ended !== undefined) return task
  // A pending retry or a newly paused quest can supersede a caller's snapshot.
  if (get("quest", q.id) !== q || get("task", task.id) !== task) return task
  const t: KeptTask = task
  const run = task.run
  if (!timestamp(q.ended) || !timestamp(run.started) || q.ended <= run.started ||
      !run.thread || !run.server || !run.model || !Number.isSafeInteger(task.n) || task.n < 1 ||
      run.asked || run.toolAsking || run.toolAsked?.length || t.check || t.workerStart || t.parked ||
      t.retryRun || t.retryProof || t.retryMerge || t.repairEvidence || t.failedRepair || t.providerRecovery ||
      t.workerRepairs || t.collisionRetry || t.retainedRental || t.proofs?.some(p => p.state === "runs" || p.state === "waits") ||
      q.workerStart || q.retainedCheckouts || q.voiceLaunch || q.voiceHold || q.undo || q.wait ||
      q.agents?.some(a => a.state === "running" || (a.thread === run.thread && a.started >= run.started))) return task

  const events = q.events ?? []
  const last = events.at(-1)
  if (last?.what !== "delivered" || last.at !== q.ended) return task
  // A new claim, interruption, repeated completion or out-of-order write is
  // ambiguous. Do not use an older attempt on the same thread as evidence.
  const activity = events.filter(e => e.n === t.n)
  const [began, joined, done] = activity.slice(-3)
  if (!began || !joined || !done || began.what !== "begun" || joined.what !== "step" || joined.step !== "join" ||
      done.what !== "done" || began.server !== run.server || began.model !== run.model || done.server !== run.server ||
      (done.model && done.model !== run.model) || (joined.model && joined.model !== run.model) ||
      (joined.server && joined.server !== run.server) ||
      !timestamp(began.at) || !timestamp(joined.at) || !timestamp(done.at) ||
      !(run.started <= began.at && began.at <= joined.at && joined.at <= done.at && done.at <= q.ended) ||
      activity.slice(0, -3).some(e => !timestamp(e.at) || e.at >= run.started)) return task
  if (events.some(e => !timestamp(e.at) || e.at > last.at ||
      (e.at >= run.started && ["stopped", "paused", "resumed", "stuck"].includes(e.what)))) return task
  // Only the rare inconsistent row incurs a lookup across all tasks, including
  // any which the bounded activity page could not include.
  const matches = all("task").filter(other => other.quest === q.id && other.n === t.n)
  if (matches.length !== 1 || matches[0] !== t) return task
  return { ...task, state: "done", run: { ...run, ended: done.at } }
}
