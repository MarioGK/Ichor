/** Retrying one failure must not stop other writers or change a pending launch identity. */
import type { QuestDecision } from "../quest-decision.ts"
import { closeQuestions } from "../ask.ts"
import { nextHour } from "../clock.ts"
import { fresh, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { writeQuest } from "./record.ts"

/** A timed-out replan still has the previous plan's tasks. Reconcile the Leader first. */
export function resumePendingPlan(q: Kept, change: Partial<Kept>, decision?: QuestDecision) {
  if (q.state !== "stuck" || !q.workerStart || q.leader) return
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
  const active = new Set<string>()
  for (const t of tasksOf(q) as KeptTask[]) {
    if (t.providerRecovery) active.add(t.providerRecovery.thread)
    if (t.state !== "running") continue
    if (t.run && !t.run.ended) active.add(t.run.thread)
    if (t.check && !t.check.ended) active.add(t.check.thread)
  }
  closeQuestions(q, "Trying the quest again.", item => !active.has(item.thread))
}
