/** Retrying one failure must not stop other writers or change a pending launch identity. */
import type { QuestDecision } from "../quest-decision.ts"
import { closeQuestions } from "../ask.ts"
import { nextHour } from "../clock.ts"
import { fresh, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { pendingPlan, retryThreads } from "./retry-preview.ts"
import { writeQuest } from "./record.ts"

/** A timed-out replan still has the previous plan's tasks. Reconcile the Leader first. */
export function resumePendingPlan(q: Kept, change: Partial<Kept>, decision?: QuestDecision) {
  if (!pendingPlan(q)) return
  const next = writeQuest(q, {
    ...change, state: "planning", clock: nextHour(q.clock), advice: q.advice, resuming: undefined,
    stepFails: undefined, finishFails: undefined, ended: undefined, why: undefined,
    closed: false, cleaned: false, cleanup: undefined,
  }, { what: "resumed", decision })
  closeRetryQuestions(next)
  return fresh(next) ?? next
}

/** Keep unanswered questions and unsent replies attached to the threads we resume. */
export function closeRetryQuestions(q: Kept) {
  const active = retryThreads(tasksOf(q) as KeptTask[])
  closeQuestions(q, "Trying the quest again.", item => !active.has(item.thread))
}
