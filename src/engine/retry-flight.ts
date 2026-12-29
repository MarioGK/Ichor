import type { QuestDecision } from "../quest-decision.ts"
import { closeQuestions } from "../ask.ts"
import { nextHour } from "../clock.ts"
import { fresh, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { pendingPlan, retryThreads } from "./retry-preview.ts"
import { writeQuest } from "./record.ts"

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

export function closeRetryQuestions(q: Kept) {
  const active = retryThreads(tasksOf(q) as KeptTask[])
  closeQuestions(q, "Trying the quest again.", item => !active.has(item.thread))
}
