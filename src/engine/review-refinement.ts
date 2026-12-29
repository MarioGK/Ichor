import { unchangedScope } from "../proof-scope.ts"
import { endReview, reviewOf } from "../seraphim.ts"
import { retireReview } from "../t3.ts"
import { type Kept, highestTask, tasksOf } from "./kept.ts"
import { added, addTask } from "./orders.ts"
import { closeWait, writeQuest } from "./record.ts"

/** The quest and tasks are separate documents. Keep the assignment with the
 * invalidation so a restart between writes cannot skip the new work. */
export function restoreReviewTask(q: Kept) {
  if (!q.reviewAddition || q.reviewTask === undefined) return
  if ((q.state === "paused" ? q.before : q.state) !== "working") return
  const tasks = tasksOf(q)
  if (highestTask(q, tasks) >= q.reviewTask) return
  addTask(q, added(q.reviewAddition, q))
}

export function reopenReview(q: Kept, text: string) {
  const scope = q.scope ?? unchangedScope()
  const launch = q.voiceLaunch && !q.voiceLaunch.task ? q.voiceLaunch.run : undefined
  const active = reviewOf(q)
  const ended = active && !active.over ? endReview(active, "New words were added to the quest.") : undefined
  const next = writeQuest(q, {
    ...(q.state === "paused" ? { before: "working" } : { state: "working" }),
    reviewTask: highestTask(q, tasksOf(q)) + 1, reviewAddition: text,
    // Burn even an unrecorded launch's branch so recovery cannot rediscover it.
    starts: (q.starts ?? 0) + 1,
    ...(launch && { voiceLaunch: undefined }),
    ...(ended && { review: ended.review }),
    judge: undefined, short: undefined, passed: undefined, commit: undefined,
    provedCommit: undefined, smallChecked: undefined, tested: undefined, trying: undefined,
    landing: undefined, mainProofRetry: undefined, why: undefined,
    ...(q.proofs?.length && {
      scope: { ...scope, history: [...scope.history, ...q.proofs] }, proofs: undefined,
    }),
  }, ...closeWait(q))
  restoreReviewTask(next)
  for (const old of new Set([q.judge, q.short?.by, launch, ...(ended?.busy ?? [])])) {
    if (old && !old.ended) void retireReview(old)
  }
  return next
}
