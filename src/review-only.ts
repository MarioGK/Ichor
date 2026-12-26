import { lookOnly } from "./status.ts"
import type { Quest, Task } from "./types.ts"

export const scoutsOnly = "A review needs scouts only. Give a report without changing code."

// False is a decision too. Only infer from tasks for quests saved before the flag existed.
export function reviewDecision(q: Quest, tasks: readonly Pick<Task, "role">[]): boolean | undefined {
  if (q.reviewOnly !== undefined) return q.reviewOnly
  if (q.report) return true
  // The fast lane creates its own builder before any Leader plan exists.
  if (!q.small && tasks.length) return lookOnly(tasks)
}

export function reviewPlanProblem(plan: { tasks?: unknown; rest?: unknown; movedFindings?: unknown; restWait?: unknown }, split: boolean) {
  if (split || plan.rest || plan.restWait || (Array.isArray(plan.movedFindings) && plan.movedFindings.length))
    return "A review cannot be split or leave work for another quest."
  // Check the entire offer before readTasks drops incomplete entries or defaults a role to builder.
  if (!Array.isArray(plan.tasks) || !plan.tasks.length || plan.tasks.some(t => t?.role !== "scout"))
    return "Every task must explicitly name a scout."
}

type SavedTask = Task & { merge?: unknown; retryRun?: boolean; retryMerge?: unknown; proofTarget?: string; together?: boolean }

export function reviewProblem(q: Quest, tasks: SavedTask[]) {
  const state = q.state === "paused" ? q.before ?? "working" : q.state
  if (q.small || q.judge || q.short || q.pushed || q.commit || ["judging", "push?", "pushing", "going"].includes(state))
    return "A review cannot build, go to the Angel or publish."
  if (tasks.some(t => t.role !== "scout" || t.merge || t.together || t.retryRun || t.retryMerge || t.commit || t.proofTarget || t.check))
    return scoutsOnly
  if (tasks.some(t => t.state === "done" && (typeof t.summary !== "string" || !t.summary.trim())))
    return "A scout finished without a report."
  if (state === "working" || state === "asking") {
    if (!tasks.length) return "A review needs a scout to give a report."
    const open = tasks.filter(t => t.state !== "done")
    const ready = new Set(tasks.filter(t => t.state === "done").map(t => t.n))
    if (open.length && open.every(t => t.state === "waiting" && !t.after.every(n => ready.has(n))))
      return "No scout can start. Check which reports each scout needs."
  }
}
