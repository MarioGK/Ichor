import { openWait, shownQuestions } from "../../status.ts"
import { activeCase } from "../../status/shared.ts"
import type { Quest, Task } from "../../types.ts"
import type { MomentDetail, MomentName } from "./types.ts"

const fallback: Partial<Record<MomentName, string>> = {
  posted: "Queued", taken: "Planning", judge: "Angel review", back: "Working",
  stuck: "Stuck", delivered: "Delivered", live: "Delivered", task: "Done", vein: "Done",
}

/** Old snapshots and catalogue samples have no quest to consult at playback. */
export function transitionLabel(d: MomentDetail): string | undefined {
  if (d.stateLabel) return d.stateLabel
  if (d.name === "asks") {
    if (d.decision === "plan") return "Plan approval requested"
    if (d.decision === "release") return "Release approval requested"
    return "Waiting"
  }
  if (d.name === "passed" && d.sample) return "Passed"
  return fallback[d.name]
}

function destination(name: MomentName, stateLabel: string, stateExplanation: string) {
  return { name, stateLabel, stateExplanation }
}

const stages = {
  posted: destination("posted", "Queued", "The quest is on the board."),
  planning: destination("taken", "Planning", "The Leader is preparing the plan."),
  asking: destination("asks", "Plan approval requested", "The plan is ready for a decision."),
  working: destination("taken", "Working", "The team is building the quest."),
  judging: destination("judge", "Angel review", "The Angel is checking the work."),
  "push?": destination("asks", "Release approval requested", "The work is ready for a release decision."),
  pushing: destination("passed", "Finishing", "The changes are being sent to the repository."),
  going: destination("passed", "Going live", "The site is updating."),
  delivered: destination("delivered", "Delivered", "The work is complete."),
  paused: destination("stuck", "Paused", "Work is on hold until someone resumes it."),
  stopped: destination("stuck", "Stopped", "Work on the quest has ended."),
  stuck: destination("stuck", "Stuck", "The quest cannot continue."),
} satisfies Record<Quest["state"], ReturnType<typeof destination>>

const question = destination("asks", "Question requested", "An answer is needed to continue.")
const failedCheck = destination("stuck", "Broken", "A check failed.")
const waiting = destination("stuck", "Waiting", "Work can continue when the wait ends.")

// A failed check can remain attached to a later retry. Announce the new result once.
function newFailure(old: Quest | Task, now: Quest | Task) {
  return now.proofs?.some(p => p.state === "bad" && !old.proofs?.some(x => x.id === p.id && x.state === "bad"))
}

function questState(q: Quest) {
  const stage = stages[q.state]
  if (q.state === "stopped") {
    if (q.joined !== undefined) return destination("stuck", "Joined", "Another quest now includes this work.")
    if (q.undo) return destination("stuck", "Taken back", "The changes were removed.")
    return stage
  }
  if (q.state === "asking" || q.state === "push?" || q.state === "paused") return stage
  if (q.broke && !q.backWanted) return destination("stuck", "Broken", "A live check found a problem.")
  if (q.state === "delivered") return stage
  const help = q.state === "stuck" || activeCase(q) ? q.help : undefined
  if (help?.state === "asked" && help.question && !q.may) return question
  if (help?.state === "waiting") return destination("stuck", "Waiting", "Recovery will resume automatically.")
  if (help?.state === "looking") return destination("stuck", "Looking", "The God is investigating the problem.")
  if (q.state === "stuck") return stage
  if (help?.state === "asked" || q.wait || q.wants || openWait(q).open) return waiting
  if ((q.state === "working" || q.state === "planning") && !q.anyway && q.behind?.length)
    return destination("stuck", "Waiting", "Another quest must finish first.")
  if (q.state === "planning" && q.small) return stages.working
  return stage
}

function showsPrompts(q: Quest) {
  return !["asking", "push?", "stopped", "paused", "delivered"].includes(q.state)
}

function promptState(kind: string | undefined) {
  if (kind === "approval") return destination("asks", "Permission needed", "An agent needs permission to continue.")
  if (kind === "unread") return destination("asks", "Stuck", "An agent’s question could not be read.")
  return question
}

export function currentDestination(q: Quest, captured?: string) {
  // A question that was already open does not replace a later state change.
  const prompt = showsPrompts(q) && shownQuestions(q).find(x => promptState(x.kind).stateLabel === captured)
  if (prompt) return promptState(prompt.kind)
  const state = questState(q)
  // Retain a newly failed check, without reviving old failures on a retry.
  if (captured === failedCheck.stateLabel && (state === stages.working || state === stages.judging)
    && q.proofs?.some(p => p.state === "bad")) return failedCheck
  return state
}

/** Compare visible requests by identity, so editing or closing one never reopens another. */
export function questTransition(old: Quest, q: Quest) {
  const before = shownQuestions(old), after = showsPrompts(q) ? shownQuestions(q) : []
  const added = after.find(x => !before.some(y => y.id === x.id))
  if (added) return promptState(added.kind)
  const next = questState(q)
  if (old.state !== q.state) return next
  if (after.length) return
  if ((before.length && showsPrompts(old)) || next.stateLabel !== questState(old).stateLabel) return next
  if ((next === stages.working || next === stages.judging) && newFailure(old, q)) return failedCheck
}

export function taskTransition(old: Task, t: Task) {
  if (t.state !== "done" && newFailure(old, t)) return failedCheck
  if (old.state === t.state) return
  switch (t.state) {
    case "waiting": return destination("vein", "Waiting", "The part is queued for work.")
    case "running": return destination("vein", "Working", "Work on the part has started.")
    case "stuck": return destination("stuck", "Stuck", "Work on the part cannot continue.")
  }
}
