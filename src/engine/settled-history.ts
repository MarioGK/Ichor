import type { Listed, ThreadShown } from "../t3.ts"

// Quest numbers and even the first branch name can recur after a workspace
// reset. Exclude only a finished, unclaimed thread from before this wish.
// Its checkout can already have been removed. Never adopt or touch it.
export function settledHistory(row: Listed, d: ThreadShown, before: number) {
  const th = d.thread
  const made = Date.parse(row.createdAt ?? ""), ended = Date.parse(row.settledAt ?? "")
  const changed = Date.parse(row.updatedAt)
  return row.settled === true && th.settled === true && row.status === "completed" && th.status === row.status &&
    row.projectId && row.projectId === th.projectId && row.threadId === th.threadId && row.title === th.title &&
    !row.parentThreadId && row.waitingForInput === false && row.blockedOnThreadWait === false &&
    (row.pendingBackgroundTasks === 0 || (Array.isArray(row.pendingBackgroundTasks) && !row.pendingBackgroundTasks.length)) &&
    !row.pinned && !row.snoozed && row.createdAt === th.createdAt && row.settledAt === th.settledAt &&
    row.updatedAt === th.updatedAt && made <= ended && ended <= changed && changed < before &&
    th.activeRunId === null && !!th.latestRunId && th.latestRunId === d.messages?.at(-1)?.runId &&
    (!("pendingRequestCount" in row) || row.pendingRequestCount === 0) &&
    (!("runCount" in row) || row.runCount === th.runCount) &&
    (!("activeRunId" in row) || row.activeRunId === null) &&
    (!("latestRunId" in row) || row.latestRunId === th.latestRunId) &&
    (!("branch" in row) || row.branch === th.branch)
}
