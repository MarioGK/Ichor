/** A quest or a task starts again and keeps what is finished. */
import type { QuestDecision } from "../quest-decision.ts"
import { closeQuestions } from "../ask.ts"
import { nextHour } from "../clock.ts"
import { clearLimits } from "../models.ts"
import * as prompts from "../prompts.ts"
import { inferStuckCause } from "../status.ts"
import { get, save } from "../store.ts"
import { OVERRIDE_LINE } from "../stuck.ts"
import type { Project, QuestHelp, StuckCause } from "../types.ts"
import { retryDelivery, retryTask, retryWork } from "./retry-preview.ts"
import { ROUNDS, type Kept, type KeptTask, tasksOf, fresh, hasBegun, hasLiveAgent } from "./kept.ts"
import { type Event, writeQuest } from "./record.ts"
import { settle, halt, over } from "./threads.ts"
import { taskWaits } from "./waits.ts"
import { claim, addRepairTask, leftRepair } from "./orders.ts"
import { repairAttempt } from "../repair-evidence.ts"
import { dependencyResume } from "./failed-repair.ts"
import { keptParked } from "./lane.ts"
import { clearLaunchBackoff } from "./launch-backoff.ts"
import { goingState } from "./live.ts"
import { deliver } from "./land.ts"
import { fails } from "../quests.ts"
import { closeRetryQuestions, resumePendingPlan } from "./retry-flight.ts"
import { attemptKey } from "./worker-start.ts"

export type ResetTaskOpts = {
  dependency?: { quest: Kept; starts: number }
  /** Continue from the task's own pushed branch or parked work. */
  parkWork?: boolean
  /** Guidance appended under OVERRIDE_LINE when not already in the brief. */
  repairText?: string
  /** Allowed alternative if the selected builder reaches a limit. */
  model?: string
}

/** Shared reset for one task: tries 0, waiting, optionally keeping its pushed/parked work, override text and model. */
export function resetTaskForRetry(task: KeptTask, opts: ResetTaskOpts = {}): KeptTask {
  const t = (get("task", task.id) as KeptTask | undefined) ?? task
  const step = retryTask(t, t.state === "running" && get("quest", t.quest)?.state === "stuck", opts.parkWork)
  if (step.kind === "running") return t
  if (step.kind !== "reset") return t.state === "stuck"
    ? save("task", { ...t, state: step.state, stepFails: undefined } as KeptTask) as KeptTask
    : t
  const { interrupted, parked } = step
  // The terminal capture owns settlement and its storage barrier. A concurrent
  // dependency reset must not bypass that barrier or settle the turn again.
  if (t.run && !interrupted && !t.repairEvidence && !t.failedRepair) void settle(t.run)
  if (t.check) void (t.check.ended ? settle(t.check) : halt(t.check))
  taskWaits.delete(t.id)
  const repairText = opts.repairText?.trim() || ""
  const nextBrief = repairText && !t.brief.includes(repairText)
    ? `${t.brief}\n\n${OVERRIDE_LINE}\n${repairText}`
    : t.brief
  const resume = opts.dependency && t.failedRepair && dependencyResume(opts.dependency.quest, t, opts.dependency.starts, nextBrief)
  const q = get("quest", t.quest) as Kept | undefined
  if (q) clearLaunchBackoff(attemptKey(q, t))
  const saved = save("task", {
    ...t,
    repairEvidence: t.run?.ended && t.repairEvidence?.attempt === repairAttempt(t, t.run) ? t.repairEvidence : undefined,
    ...(resume && { failedRepair: { ...t.failedRepair!, resume } }),
    brief: nextBrief,
    ...(opts.model && { limitAlternative: opts.model }),
    state: "waiting",
    tries: 0,
    tried: undefined,
    why: undefined,
    stepFails: undefined,
    commit: undefined,
    base: undefined,
    proofTarget: undefined,
    proofs: undefined,
    proved: undefined,
    agentProve: undefined,
    picAsked: undefined,
    checked: undefined,
    notes: undefined,
    shots: undefined,
    result: undefined,
    checkTries: 0,
    checkStarts: 0,
    retryRun: undefined,
    retryProof: undefined,
    retryMerge: undefined,
    mergeTries: 0,
    ...(opts.dependency ? {} : { workerRepairs: undefined }),
    collisionRetry: undefined,
    siblingCancelled: undefined,
    sleepCopy: undefined,
    retainedRental: undefined,
    parked,
    run: t.run && (t.run.ended ? t.run : over(t.run)),
    check: t.check && (t.check.ended ? t.check : over(t.check)),
  } as KeptTask) as KeptTask
  if (q) clearLaunchBackoff(attemptKey(q, saved))
  return saved
}

export type ReopenOpts = {
  dependencyResume?: boolean
  decision?: QuestDecision
  /** A pre-dispatch failure never invalidates pending tasks or their evidence. */
  afterDispatchRepair?: boolean
  clearHelp?: boolean
  keepReplanned?: boolean
  parkStuck?: boolean
  repairText?: string
  cause?: StuckCause
  model?: { tier: "party" | "judge"; model: string }
  forSmaller?: string
  wholeQuest?: boolean
  help?: QuestHelp
}

/** Shared reopening logic used by both owner Try again and the God's stuck-quest repairs. */
export function reopenQuest(p: Project, quest: Kept, opts: ReopenOpts = {}) {
  const q = fresh(quest)
  if (!q || (opts.decision && q !== quest)) return
  // Only the owner’s explicit retry resets provider and capacity limits.
  if (opts.clearHelp) clearLimits()
  for (const t of tasksOf(q)) taskWaits.delete(t.id)
  goingState.delete(q.id)
  for (const k of [...fails.keys()]) if (k.includes(q.id)) fails.delete(k)

  const helpUpdate = {
    ...(opts.clearHelp ? { flashFailures: undefined, help: undefined, advice: undefined, godNote: undefined, twiceReset: undefined } : opts.help ? { help: opts.help } : {}),
    stepFails: undefined,
    finishFails: undefined,
  }
  // Whoever starts it again gives it a new hour. With the old one it would end again at once.
  const set = (change: Partial<Kept>, ...events: Event[]) => writeQuest(q, { clock: nextHour(q.clock), ...change }, ...events)

  const resumed: Event = { what: "resumed", decision: opts.decision }
  const delivery = retryDelivery(p, q)
  if (delivery) {
    if (delivery === "live") set({ ...helpUpdate, state: "going", pushed: Date.now(), resuming: undefined, broke: undefined, backWanted: undefined, ended: undefined, why: undefined, closed: false, cleaned: false, cleanup: undefined }, resumed, { what: "pushing" })
    else {
      if (opts.clearHelp || opts.help) writeQuest(q, helpUpdate)
      deliver(p, fresh(q) ?? q, undefined, opts.decision)
    }
    closeQuestions(q, "Trying the quest again.")
    return
  }

  if (resumePendingPlan(q, helpUpdate, opts.decision)) return

  if (opts.forSmaller && !tasksOf(q).some(t => (t as KeptTask).providerRecovery)) {
    for (const t of tasksOf(q)) if (t.state !== "done") {
      if (t.run && !t.run.ended) void halt(t.run)
      if (t.check && !t.check.ended) void halt(t.check)
    }
    const reset = set({
      ...helpUpdate,
      state: "planning",
      advice: opts.wholeQuest ? prompts.SMALLER + opts.forSmaller : opts.forSmaller,
      ...(opts.wholeQuest && {
        round: 1, testRounds: 0, merges: 0, found: [], asked: undefined, passed: undefined,
        trying: undefined, tested: undefined, clash: undefined, alone: undefined, slow: undefined,
      }),
      leader: undefined,
      absentAsked: undefined,
      retryShorter: undefined,
      cutAsked: undefined,
      judge: undefined,
      short: undefined,
      provedCommit: undefined,
      resuming: undefined,
      tries: 0,
      ended: undefined,
      why: undefined,
      closed: false,
      cleaned: false,
      cleanup: undefined,
    }, resumed, { what: "step", step: "branch" })
    closeQuestions(reset, "Trying the quest again.")
    return
  }

  const tasks = tasksOf(q) as KeptTask[]
  // The start counter is part of every saved worker's attempt key.
  const { starts, review, leftTexts, openTasks } = retryWork(q, tasks)
  const cause = opts.cause ?? inferStuckCause(q)
  const repairText = opts.repairText?.trim() || ""

  const planUpdate = opts.model?.tier === "judge"
    ? {
        ...(q.plan ? { plan: { ...q.plan, judge: opts.model.model } } : {}),
        instead: { ...q.instead, judge: opts.model.model },
      }
    : {}

  const repairFiles = q.left?.files?.length ? [...new Set([...(q.files ?? []), ...q.left.files])] : undefined

  if (!review && opts.parkStuck && (cause === "rounds" || leftTexts.length > 0)) {
    const problems = leftTexts.length ? leftTexts : (repairText ? [repairText] : [])
    if (problems.length) {
      const rt = addRepairTask(q, problems, leftRepair(q))
      const model = opts.model?.tier === "party" ? opts.model.model : undefined
      if (repairText || model) resetTaskForRetry(rt, { repairText, model })
    }
    const afterTasks = tasksOf(q)
    const resuming = afterTasks.length > 0 && !hasLiveAgent({ ...q, leader: undefined, judge: undefined }, afterTasks)
    const reset = set({
      ...helpUpdate,
      ...planUpdate,
      ...(repairFiles && { files: repairFiles }),
      state: "posted",
      leader: q.leader,
      retryShorter: undefined,
      judge: undefined,
      short: undefined,
      provedCommit: undefined,
      round: Math.max(q.round, ROUNDS) + 1,
      merges: 0,
      left: undefined,
      tries: 0,
      starts,
      pushed: undefined,
      resuming: resuming || undefined,
      behind: undefined,
      behindStuck: undefined,
      behindOwner: undefined,
      behindStopped: undefined,
      ended: undefined,
      why: undefined,
      closed: false,
      cleaned: false,
      cleanup: undefined,
    }, resumed)
    closeRetryQuestions(reset)
    claim(p, fresh(reset) ?? reset)
    return
  }

  for (const t of openTasks) {
    const isStuck = !!opts.parkStuck && t.state === "stuck"
    if (opts.afterDispatchRepair) {
      if (isStuck) save("task", { ...t, state: "waiting", why: undefined, stepFails: undefined, parked: keptParked(t, true) } as KeptTask)
      continue
    }
    resetTaskForRetry(t, {
      parkWork: isStuck,
      ...(isStuck && opts.dependencyResume && starts !== undefined && { dependency: { quest: q, starts } }),
      repairText: isStuck ? repairText : undefined,
      model: opts.model?.tier === "party" ? opts.model.model : undefined,
    })
  }

  let createdTask = false
  if (!opts.parkStuck && leftTexts.length) {
    const rt = addRepairTask(q, leftTexts, leftRepair(q))
    if (opts.model?.tier === "party") save("task", { ...rt, limitAlternative: opts.model.model } as KeptTask)
    createdTask = true
  } else if (!review && opts.parkStuck && !openTasks.length && repairText) {
    const rt = addRepairTask(q, [repairText], { title: "Repair from the God" })
    if (opts.model?.tier === "party") save("task", { ...rt, limitAlternative: opts.model.model } as KeptTask)
    createdTask = true
  }

  const afterTasks = tasksOf(q)
  const clearBegan = !opts.keepReplanned && !afterTasks.some(t => t.state === "done") && !hasBegun(q, afterTasks)
  const nextRound = opts.keepReplanned ? q.round : 1
  const nextReplanned = opts.keepReplanned ? q.replanned : undefined
  const nextBegun = (!clearBegan && q.began !== undefined) || hasBegun({ ...q, round: nextRound, replanned: nextReplanned }, afterTasks)
  const resuming = afterTasks.length > 0 && nextBegun && !hasLiveAgent({ ...q, leader: undefined, judge: undefined }, afterTasks)
  const reset = set({
    ...helpUpdate,
    ...planUpdate,
    ...(repairFiles && { files: repairFiles }),
    state: "posted",
    leader: afterTasks.length || leftTexts.length || createdTask ? q.leader : undefined,
    absentAsked: undefined,
    retryShorter: undefined,
    cutAsked: undefined,
    judge: undefined,
    short: undefined,
    provedCommit: undefined,
    round: nextRound,
    merges: 0,
    ...(opts.keepReplanned ? {} : { found: [], replanned: undefined, lostTasks: tasks.some(t => t.providerRecovery) ? q.lostTasks : undefined }),
    left: undefined,
    tries: 0,
    starts,
    pushed: undefined,
    resetBranch: undefined,
    ...(clearBegan && { began: undefined }),
    resuming: resuming || undefined,
    behind: undefined,
    behindStuck: undefined,
    behindOwner: undefined,
    behindStopped: undefined,
    ended: undefined,
    why: undefined,
    closed: false,
    cleaned: false,
    cleanup: undefined,
  }, resumed)
  closeRetryQuestions(reset)
  claim(p, fresh(reset) ?? reset)
}
