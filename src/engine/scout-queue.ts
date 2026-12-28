/** A verified return to the queue needs a dispatch turn before the old
 * deadline can replan the quest. The original clock and retry limit stay put. */
import { HOUR } from "../clock.ts"
import { WORKER_QUEUE } from "../status/shared.ts"
import { get, save } from "../store.ts"
import { listThreads, writerDetails } from "../t3.ts"
import type { Project } from "../types.ts"
import { branchOf, fresh, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { lookupReceipt, originOf } from "./legacy-start.ts"
import { closeWait, move } from "./record.ts"
import { attemptKey } from "./worker-start.ts"
import { readableWorker } from "./worker-terminal.ts"

function recovered(q: Kept, t: KeptTask) {
  return t.role === "scout" && !t.files?.length && !t.run && t.tries === 0 && t.workerRepairs?.count === 1 &&
    t.workerRepairs.key === attemptKey(q, t)
}

export function awaitingScout(q: Kept, t: KeptTask) {
  const at = t.workerRepairs?.scoutQueuedAt
  // A quick scout can finish between ticks. Give its dependents the same
  // bounded window, without resetting it when the scout starts or finishes.
  return !!at && t.role === "scout" && at <= Date.now() && Date.now() - at < HOUR.write &&
    ((t.state === "waiting" && recovered(q, t)) || (t.state === "done" && t.tries === 1 &&
      recovered(q, { ...t, tries: 0, run: undefined })))
}

// Older recoveries could immediately time out, leaving an unsent Leader lookup
// for the unchanged plan. Never cancel a submission or touch an active worker.
export async function resumeScoutQueue(p: Project, q: Kept) {
  const x = q.workerStart
  if (!x || x.phase !== "lookup" || !q.replanned?.startsWith("Not done in time:") ||
      !q.replanned.includes(WORKER_QUEUE) || q.leader || q.advice || q.clock?.again !== 1 || q.clock.last ||
      x.lookupReceipt !== lookupReceipt(x) || x.key !== attemptKey(q) ||
      x.branch !== branchOf(q) + "-plan-" + ((q.starts ?? 0) + 1) || x.base !== "origin/" + branchOf(q)) return false
  const cut = q.events?.findLast(e => e.what === "step" && e.step === "cut")
  if (!cut?.why?.endsWith(WORKER_QUEUE) || !q.replanned.startsWith(cut.why) ||
      cut.at < q.clock.from || q.agents?.some(a => !a.ended) || q.judge || q.small) return false
  const tasks = tasksOf(q) as KeptTask[]
  const open = tasks.filter(t => t.state !== "done")
  if (!open.some(t => recovered(q, t) && !t.workerRepairs?.scoutQueuedAt) ||
      open.some(t => t.run || t.check || t.workerStart || t.parked || t.commit || t.providerRecovery ||
        t.retryRun || t.retryProof || t.retryMerge || t.sleepCopy || t.merge || t.branchRetry || t.retainedRental || t.tries !== 0 ||
        (t.state !== "waiting" && !(t.state === "stuck" && t.why === "Not done in time.")))) return false
  const server = get("server", x.server)
  const valid = () => {
    const s = get("server", x.server)
    return s && s.load?.online && readableWorker(s, p) && originOf(s, p) === x.origin &&
      fresh(q) === q && get("project", p.id) === p && tasksOf(q).length === tasks.length &&
      tasks.every(t => get("task", t.id) === t)
  }
  if (!server || !valid()) return false
  const rows = await listThreads(server, p, 20_000, true).catch(() => undefined)
  if (!rows || !valid() || rows.some(r => !r?.title || !r.threadId || !r.projectId || !r.status ||
      r.projectId !== rows[0]?.projectId || ("branch" in r && r.branch === x.branch)) ||
      new Set(rows.map(r => r.threadId)).size !== rows.length) return false
  const candidates = rows.filter(r => r.title === x.title)
  if (candidates.length > 16) return false
  for (const row of candidates) {
    const prior = q.agents?.find(a => a.thread === row.threadId && a.role === "leader" && a.server === x.server)
    if (typeof row.settled !== "boolean" || !prior?.ended || prior.ended > q.clock.from || !q.threads?.includes(row.threadId) ||
        !prior.branch || prior.branch === x.branch || !["completed", "failed"].includes(row.status) ||
        row.waitingForInput || row.blockedOnThreadWait || pending(row.pendingBackgroundTasks)) return false
    const th = (await writerDetails(server, row.threadId).catch(() => undefined))?.thread
    if (!valid() || !th || th.projectId !== row.projectId || th.title !== row.title || th.branch !== prior.branch ||
        th.status !== row.status || th.settled !== row.settled || th.activeRunId !== null || th.pendingRequestCount !== 0 ||
        th.waitingForInput || th.blockedOnThreadWait || th.pendingApprovalCount || pending(th.pendingBackgroundTasks) ||
        th.pendingApprovalRequestIds?.length || th.pendingQuestionRequestIds?.length || th.pendingRequests?.length ||
        th.queuedMessageCount || th.pendingMessageCount || th.queuedMessages?.length || th.pendingMessages?.length) return false
  }
  for (const t of open) if (t.state === "stuck") save("task", { ...t, state: "waiting", why: undefined })
  move(q, { state: "working", workerStart: undefined, why: undefined, replanned: undefined },
    ...closeWait(q), { what: "resumed", why: "The recovered scout can continue the existing plan." })
  return true
}

function pending(tasks: number | readonly unknown[] | null | undefined) {
  return tasks != null && tasks !== 0 && !(Array.isArray(tasks) && tasks.length === 0)
}
