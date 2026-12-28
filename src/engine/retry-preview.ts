import { createHash } from "node:crypto"
import { questConfirmation } from "../quest-confirmation.ts"
import type { RetryPreview } from "../retry-preview.ts"
import { reviewDecision } from "../review-only.ts"
import { hide } from "../secret.ts"
import type { Project, Quest } from "../types.ts"
import { highestTask, type Kept, type KeptTask } from "./kept.ts"
import { keptParked } from "./lane.ts"
import { isLaunchEscalated } from "./launch-backoff.ts"
import { hasOwnerRecoveryHold, isRetiredUnreceiptedRun, taskRecoveryHold } from "./recovery-retry.ts"
import { attemptKey } from "./worker-start.ts"

export const retryVoiceFirst = (q: Kept) => q.state === "stuck" && !!q.voiceHold
export const pendingPlan = (q: Kept) => q.state === "stuck" && !!q.workerStart && !q.leader
export const retryDelivery = (p: Project, q: Kept) =>
  q.pushed && q.commit ? (p.live ? "live" : "repository") : undefined

export function leftProblems(q: Kept): string[] {
  if (!q.left?.findings.length) return []
  const byN = new Map((q.findings ?? []).map(f => [f.n, f.text]))
  return q.left.findings.map(n => byN.get(n)).filter((s): s is string => !!s)
}

export function retryWork(q: Kept, tasks: KeptTask[]) {
  const review = reviewDecision(q, tasks)
  return {
    review,
    leftTexts: review ? [] : leftProblems(q),
    openTasks: tasks.filter(t => t.state !== "done"),
    starts: tasks.some(t => t.workerStart || t.providerRecovery) ? q.starts : (q.starts ?? 0) + 1,
  }
}

/** Classify only unfinished tasks. Re-read the task before applying this decision. */
export function retryTask(t: KeptTask, stuck: boolean, parkWork = false) {
  if (t.state === "running" && stuck) return { kind: "running" } as const
  if (t.workerStart) return { kind: "pending", state: "waiting" } as const
  const writing = t.run && !t.run.ended
  if (t.providerRecovery || writing) return {
    kind: t.providerRecovery ? "provider" : "writer",
    state: writing ? "running" : "waiting",
  } as const
  const interrupted = t.run && (t.parked?.verifyTerminal || t.why === "Not done in time.")
  const parked = interrupted && t.run
    ? { ...t.parked, thread: t.run.thread, branch: t.run.branch, from: t.run.server, verifyTerminal: true }
    : keptParked(t, parkWork)
  return { kind: "reset", interrupted, parked } as const
}

export function retryThreads(tasks: KeptTask[]) {
  const active = new Set<string>()
  for (const t of tasks) {
    if (t.providerRecovery) active.add(t.providerRecovery.thread)
    if (t.state !== "running") continue
    if (t.run && !t.run.ended) active.add(t.run.thread)
    if (t.check && !t.check.ended) active.add(t.check.thread)
  }
  return active
}

export function joinedAddition(from: Quest, into?: Quest) {
  const state = into?.state === "paused" ? into.before : into?.state
  return state === "delivered" ? undefined : into?.better?.find(b => b.from === from.id)
}

function label(n: number, title?: string) {
  const safe = hide(title ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim()
  return "Task " + n + (safe ? " · " + (safe.length > 70 ? safe.slice(0, 69) + "…" : safe) : "")
}

/** All inputs are snapshots. Only projected titles and visible questions reach the copy. */
export function retryPreview(p: Project, q: Kept, tasks: KeptTask[], shown: Quest,
  titles: Map<string, string>, viewer: string, into?: Quest, wait?: string): RetryPreview {
  const kept: string[] = [], repeat: string[] = [], protectedWork: string[] = []
  const recovery = q.state === "working" && hasOwnerRecoveryHold(q, tasks)
  const voice = !recovery && retryVoiceFirst(q)
  const delivery = !recovery && !voice && retryDelivery(p, q)
  const planning = !recovery && !voice && !delivery && pendingPlan(q)
  const work = !recovery && !voice && !delivery && !planning
  const { review, leftTexts, openTasks } = retryWork(q, tasks)
  const done = new Set(tasks.filter(t => t.state === "done").map(t => t.n))
  if (!recovery && !voice && q.joined !== undefined) repeat.push(joinedAddition(q, into)
    ? `Remove this wish from quest ${q.joined} and retry separately`
    : `Retry separately from quest ${q.joined}`)
  if (recovery) {
    if (wait) protectedWork.push(wait)
  } else if (voice) {
    kept.push("Saved recording")
    repeat.push(q.voiceHold?.check ? "Check the original thread for voice delivery"
      : q.voiceHold?.unknown ? "Keep waiting for voice delivery confirmation" : "Resume the interrupted voice step")
  } else if (delivery) {
    kept.push("Already pushed commit")
    repeat.push(delivery === "live" ? "Check the live version again" : "Mark repository delivery complete")
  } else if (planning) {
    repeat.push("Check the pending Leader launch before planning continues")
  } else if (wait) protectedWork.push(wait)

  const after = tasks.map(t => {
    const name = label(t.n, titles.get(t.id))
    if (t.state === "done") { kept.push(name); return t }
    if (recovery) {
      const hold = taskRecoveryHold(q, t)
      if (hold) {
        if (hold.kind === "siblingMerge") {
          kept.push(name + " · saved commit receipt")
          repeat.push(name + " · verify saved commit is on quest branch, archive recovery receipt, and start fresh")
        } else if (isRetiredUnreceiptedRun(t)) {
          if (t.parked?.branch || t.run?.branch) kept.push(name + " · saved branch")
          repeat.push(name + " · verify quest branch preserves completed work, archive retired-worker record, and retry on a fresh worker")
        } else {
          if (t.parked || t.failedRepair) kept.push(name + " · saved edits")
          repeat.push(name + " · archive recovery record and retry from saved work")
        }
        return t
      }
      protectedWork.push(name + " · continues untouched")
      return t
    }
    const step = retryTask(t, q.state === "stuck")
    const parked = work && step.kind === "reset" ? step.parked : t.parked
    if (parked && !parked.verifyTerminal) kept.push(name + " · saved edits")
    if (!work) { protectedWork.push(name + " · no restart"); return t }
    if (step.kind === "reset") {
      const needs = t.after.filter(n => !done.has(n))
      if (needs.length) protectedWork.push(name + " · waits for " + needs.map(n => "Task " + n).join(", "))
      else if (step.parked?.verifyTerminal) repeat.push(name + " · check the previous worker before retrying")
      else if (step.parked) repeat.push(name + " · resume saved work")
      else repeat.push(name + (t.tries || t.run ? " · retry with a new worker launch" : " · queue for work"))
      return { ...t, state: "waiting" as const }
    }
    protectedWork.push(name + (step.kind === "pending" ? " · check pending launch"
      : t.providerRecovery?.phase === "blocked" ? " · provider recovery remains blocked"
      : t.providerRecovery ? " · provider recovery continues"
      : t.check && !t.check.ended ? " · check continues" : " · existing worker continues"))
    return step.kind !== "running" && t.state === "stuck" ? { ...t, state: step.state } : t
  })
  if (work) {
    if (leftTexts.length) repeat.push(label(highestTask(q, tasks) + 1, "Repair remaining findings"))
    else if (!tasks.length) repeat.push(q.small && !q.reviewOnly ? label(highestTask(q, tasks) + 1, shown.title) : "Restart planning")
    else if (!openTasks.length) repeat.push(review ? "Finish the scout report" : "Join completed work and repeat the Angel review")
  }
  const active = retryThreads(after)
  const visible = new Set(shown.questions?.map(item => item.id))
  for (const item of q.questions ?? []) {
    if (!visible.has(item.id) || !(item.state === "open" || (item.state === "answered" && !item.sent))) continue
    const name = item.state === "open" ? "Question " + item.n : "Unsent reply to question " + item.n
    if (recovery || voice || (!delivery && active.has(item.thread))) protectedWork.push(name)
    else repeat.push(item.state === "open" ? "Close question " + item.n : name + " will be marked sent")
  }
  // Repository-only completion records delivery locally. No other route has a firm incremental quote.
  const extraUsd = delivery === "repository" ? 0 : null
  const result = { kept, repeat, protected: protectedWork, extraUsd }
  // Do not include raw private worker identities or question data in the response.
  const confirmation = createHash("sha256").update(JSON.stringify([
    viewer, questConfirmation(shown, p), result, p.branch, p.live, p.push, p.peopleRev,
    q.outcomeId, q.n, q.starts, q.tip, q.joined, into?.id, into?.state, joinedAddition(q, into), q.pushed, q.voiceHold,
    q.workerStart, q.help?.state, q.help?.n, q.help?.question, q.left, leftTexts, q.reviewOnly, q.small, q.planHold,
    q.questions?.map(i => [i.id, i.at, i.thread, i.state, i.sent, i.answerRevision, i.correction?.revision]),
    tasks.map(t => [t.id, t.n, t.title, t.brief, t.state, t.role, t.after, t.tries, t.commit, t.parked, t.workerStart,
      t.workerRepairs, t.branchRetry, t.run?.started, t.run?.branch, t.run?.server, t.check?.started,
      t.providerRecovery, t.run?.thread, t.run?.ended, t.check?.thread, t.check?.ended,
      t.collisionRetry, t.sleepCopy, t.siblingCancelled, t.failedRepair, t.retainedRental, t.together,
      t.recoveryHistory?.length, isLaunchEscalated(attemptKey(q, t)), isRetiredUnreceiptedRun(t)]),
  ])).digest("hex")
  return { ...result, confirmation }
}
