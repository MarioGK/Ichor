/**
 * The way of a quest: a Leader claims it, plans, a party works, a judge tries it, and then it is on the main branch.
 * Every step is stored before the next one, so a restart goes on where it was. No code and no model runs here.
 */
import { watchCleanup } from "./engine/cleanup-wake.ts"
import { closeQuestions } from "./ask.ts"
import { due, sweepOld } from "./cleanup.ts"
import { due as illDue, mark, well } from "./ill.ts"
import { godFailed, godStep } from "./god.ts"
import { ended, wakeEngine } from "./hear.ts"
import { reviewRepairQuestions } from "./engine/repair-questions.ts"
import { releaseLegacyQuestions } from "./legacy-questions.ts"
import { homeTick } from "./home.ts"
import { all, automationPaused, get, taskForQuest, initialSnapshotReady, listen, manualOnly, save } from "./store.ts"
import { laneTick } from "./engine/review-lanes.ts"
import { slowWatchTick, stuckHelp, stuckTick } from "./stuck.ts"
import * as t3 from "./t3.ts"
import { unsureNotice } from "./touched.ts"
import { failBackoffMs, questFailStore, tellCleanupStopped, waitsTick, waitTiming, type FailStore } from "./waits.ts"
import { todosDue } from "./todos.ts"
import { tickReleaseGoals } from "./release-goals.ts"
import { reviewDecision, reviewProblem } from "./review-only.ts"
import { checkingDelivery, recoverDeliveries, recoveryBatch } from "./engine/delivery-recovery.ts"
import { reconcileLive, timedOut } from "./engine/reconcile-live.ts"
import { noticeTiming, liveTries, backTick, baseline, going, reconcileLive as reconcileTimeout } from "./engine/live.ts"
import { type Kept, type KeptTask, message, tasksOf, fresh } from "./engine/kept.ts"
import { reportQuest } from "./engine/quest-reports.ts"
import { writeQuest, move } from "./engine/record.ts"
import { stuck } from "./engine/say.ts"
import { wait } from "./engine/waits.ts"
import { claim } from "./engine/orders.ts"
import { tickQuest, turnTick } from "./engine/turn.ts"
import { admitLine } from "./engine/line.ts"
import { planning } from "./engine/planning.ts"
import { working, startTask } from "./engine/working.ts"
import { landWaits, testTick } from "./engine/together.ts"
import { judging } from "./engine/judging.ts"
import { undoTick } from "./engine/undo.ts"
import { afterTick, landTick, finish, readQuestNotice } from "./engine/land.ts"
import { keepHour, governScope } from "./engine/hour.ts"
import { needsCheckRecheck, recheckOldCheck } from "./check-recheck.ts"

export { RELEASE, FINDING_MAX, FINDINGS_MAX, PLAN_TOTAL_MAX, PLAN_TASKS_MAX, type Kept, type KeptRun, type KeptTask, clean, list, tasksOf } from "./engine/kept.ts"
export { keepWords } from "./engine/record.ts"
export { builtFrom, deliveryMessage } from "./engine/say.ts"
export { pauseTiming, type Seen, type WaitAnswer, patient, type TellPayload, patientAnswer, tellRun, bring, bringWithSound, dispatchTask, agent } from "./engine/threads.ts"
export { gitWait } from "./engine/waits.ts"
export { deleteQuest } from "./engine/delete.ts"
export { post, archiveProject, add, act, setQuestModel } from "./engine/orders.ts"
export { type ResetTaskOpts, resetTaskForRetry, type ReopenOpts, reopenQuest } from "./engine/again.ts"
export { taskRecoveryHold, ownerRecoveryTasks, hasOwnerRecoveryHold, verifySiblingMergeOnBranch, recoverHeldTasks } from "./engine/recovery-retry.ts"
export { readSigil, planLimits, readTasks } from "./engine/plan.ts"
export { standsAfter } from "./engine/part.ts"
export { mainMoved } from "./engine/turn.ts"
export { readRawFindings, readMissingAsked, proofWas, applyFindings } from "./engine/findings.ts"
export { TEST_MOST } from "./engine/repair.ts"
export { afterTiming, byHand } from "./engine/land.ts"
export { liveTiming, noticeTiming } from "./engine/live.ts"
export { autoCut, keepHour, governScope } from "./engine/hour.ts"

export { git, type Git } from "./git.ts"
export { wish } from "./god.ts"
export { tellChat } from "./waits.ts"
export { buildsOnNumbers } from "./first.ts"

if (!automationPaused) listen(change => {
  // The first tick replays saved quests once private reports and chat history are loaded.
  if (!initialSnapshotReady) return
  if (change.kind === "quest" && "doc" in change) reportQuest(change.doc)
})

const TICK_MS = 1_500

async function step(q: Kept) {
  const p = get("project", q.project)
  if (q.state === "push?") return p && !p.archived ? readQuestNotice(p, q) : undefined
  if (!p) return stuck(q, "The workspace is gone.", "error")
  if (p.archived || q.resuming) return
  if (keepHour(p, q)) return
  if (q.state === "posted") return void claim(p, q)
  if (q.state === "planning") return planning(p, q)
  if (q.state === "working") return working(p, q)
  if (q.state === "judging") return judging(p, q)
  if (q.state === "going") return going(p, q)
  // A paused quest starts nothing, but what runs may still finish.
  if (q.state === "paused") for (const t of tasksOf(q)) if (t.state === "running") startTask(q.id, t.id)
}

// --- The engine ---

export const busy = new Set<string>()
let engineHalted = false
let stopCleanup: (() => void) | undefined
const retryWakes = new Map<string, () => void>()
const rerun = new Map<string, () => void>()
export const fails = new Map<string, { n: number; until: number }>()

/** Stops launching new engine steps during a graceful deploy restart. */
export function haltEngine() {
  engineHalted = true
  stopCleanup?.()
  retryWakes.clear()
  rerun.clear()
}
/** Waits briefly for in-flight God/quest steps to reach their next persisted checkpoint before exit. */
export async function drainEngine(ms = 5_000) {
  for (const end = Date.now() + ms; busy.size > 0 && Date.now() < end;) await Bun.sleep(25)
}
/** One step at a time for each thing, and longer pauses after each error. Persists counts when `x` is a store; `x` may also set the pauses. */
export function once(key: string, f: () => unknown, failed: (why: string, n: number) => void, x?: FailStore | ((n: number) => number)) {
  if (engineHalted) return
  const failStore = typeof x === "function" ? undefined : x, delay = typeof x === "function" ? x : failBackoffMs
  const prev = failStore ? failStore.read() : fails.get(key)
  if (busy.has(key) || (prev?.until ?? 0) > Date.now()) return
  busy.add(key)
  Promise.resolve().then(f).then(() => {
    if (failStore) failStore.write(undefined)
    else fails.delete(key)
  }, e => {
    const cur = failStore ? failStore.read() : fails.get(key)
    const n = (cur?.n ?? 0) + 1
    const next = { n, until: Date.now() + delay(n) }
    if (failStore) failStore.write(next)
    else fails.set(key, next)
    console.error(key, message(e))
    failed(message(e), n)
  }).catch(e => console.error(key, e)).finally(() => {
    busy.delete(key)
    if (engineHalted) return
    const retry = retryWakes.get(key)
    retryWakes.delete(key)
    retry?.()
    const next = rerun.get(key)
    if (next) {
      rerun.delete(key)
      next()
    }
  })
}

const runQuest = (id: string) => once(`quest ${id}`, () => {
  const cur = get("quest", id) as Kept | undefined
  return cur ? step(cur) : undefined
}, (why, n) => {
  const cur = get("quest", id) as Kept | undefined
  if (n < waitTiming.stepTries) wait(cur, why)
  else if (cur) stuck(cur, why, "error", { stepFails: undefined })
}, questFailStore(id, "stepFails"))

/** Re-checks an in-flight quest once its current step finishes, without bypassing admission or waking peers. */
export function rerunQuestIfBusy(id: string) {
  if (engineHalted) return
  const key = `quest ${id}`
  if (busy.has(key)) rerun.set(key, () => runQuest(id))
}

export function wakeQuest(id: string) {
  const key = `quest ${id}`
  if (busy.has(key)) rerun.set(key, () => runQuest(id))
  else runQuest(id)
  // A direct wake can release shared capacity between ticks. Give other
  // working quests the same admission and preparation path in this round.
  if (get("quest", id)?.state === "working") {
    const waiting = new Set(all("task").filter(t => t.state === "waiting").map(t => t.quest))
    for (const peer of waiting) {
      const q = get("quest", peer)
      if (peer !== id && q?.state === "working" && q.undo?.state !== "taking" && q.undo?.state !== "bringing") runQuest(peer)
    }
  }
}

// A tick while the old step still owns the task would lose its admission turn.
// Keep this separate from pending thread messages in rerun.
export function wakeAfterRetry(taskId: string, ready: () => boolean) {
  if (engineHalted) return
  const key = `task ${taskId}`
  const wake = () => { if (ready()) wakeEngine() }
  if (busy.has(key)) retryWakes.set(key, wake)
  else wake()
}

export function wakeTask(questId: string, taskId: string) {
  if (!taskForQuest(questId, taskId)) return
  const key = `task ${taskId}`
  if (busy.has(key)) rerun.set(key, () => wakeTask(questId, taskId))
  else if (get("task", taskId)?.state === "waiting") wakeQuest(questId)
  else startTask(questId, taskId)
}

/** A server that could not start work gets a small check from time to time, and new work as soon as that passes. */
function illTick() {
  for (const { server, project } of illDue()) {
    const p = get("project", project)
    if (!p || p.archived) { well(server.id, project); continue }
    once(`ill ${server.id} ${project}`, async () => { try { await t3.ready(server, p); well(server.id, project) } catch (e) { mark(server.id, project, message(e)) } }, () => {})
  }
}

/** The event path and the ordinary tick share a single closure and failure budget. */
export function dispatchEnd(q: Kept) {
  const key = `end ${q.id}`
  const current = () => {
    const cur = fresh(q)
    if (!cur || cur.project !== q.project || cur.n !== q.n || cur.state !== q.state || cur.ended !== q.ended ||
        cur.outcomeId !== q.outcomeId || cur.undo?.state === "taking" || cur.undo?.state === "bringing" ||
        get("project", cur.project)?.archived) return
    return cur
  }
  if (engineHalted || q.cleaned || !due(q)) return
  if (busy.has(key)) {
    rerun.set(key, () => {
      const now = fresh(q)
      if (now && (now.state === "delivered" || now.state === "stopped")) dispatchEnd(now)
    })
    return
  }
  const failures = questFailStore(q.id, "finishFails")
  once(key, () => {
    const now = current()
    if (now && !now.cleaned && !engineHalted) return finish(now)
  }, (_, n) => {
    const now = current()
    if (now && n >= waitTiming.finishTries) {
      const stopped = move(now, { cleaned: true, finishFails: undefined })
      if (stopped) tellCleanupStopped(stopped, n)
    }
  }, { read: failures.read, write: value => { if (current()) failures.write(value) } })
}

export function tick() {
  laneTick((key, f) => once(key, f, () => {}))
  illTick()
  homeTick()
  const { orderedGroupIds, groupIds, starts } = admitLine()
  if (!manualOnly) todosDue()
  if (!manualOnly && !automationPaused) once("release goals", tickReleaseGoals, () => {})
  waitsTick()
  for (const q of all("quest")) reportQuest(q)
  for (const p of all("project")) if (!p.archived) {
    once(`god ${p.id}`, () => godStep(p), (why, n) => godFailed(p, why, n))
  }
  const allQuests = (all("quest") as Kept[]).sort((a, b) => (a.small ? 0 : 1) - (b.small ? 0 : 1))
  if (!engineHalted) stopCleanup ??= watchCleanup(allQuests, dispatchEnd)
  const byId = new Map(allQuests.map(q => [q.id, q]))
  const ordered: Kept[] = []
  for (const id of orderedGroupIds) {
    const q = byId.get(id)
    if (q) ordered.push(q)
  }
  // Only exchange positions of ordinary starts. Keep the fast lane and the
  // relative order of ongoing reviews, releases and cleanup untouched.
  const pending = new Set(starts.filter(q => byId.has(q.id)).map(q => q.id))
  const ranked = [...pending].map(id => byId.get(id)!)
  let next = 0
  for (const q of allQuests) {
    if (groupIds.has(q.id)) continue
    ordered.push(pending.has(q.id) ? ranked[next++]! : q)
  }
  const recovering = new Set<string>()
  for (const [id, group] of recoveryBatch(allQuests)) {
    const p = get("project", id), key = `delivery ${id}`
    if (!p || p.archived || busy.has(key)) continue
    once(key, () => recoverDeliveries(p, group), () => {})
    if (busy.has(key)) for (const q of group) recovering.add(q.id)
  }
  for (let q of ordered) {
    q = releaseLegacyQuestions(q) as Kept
    if (get("project", q.project)?.archived) continue
    q = governScope(q)
    // Do this synchronously, before the independent landing and shared test queues run.
    if (q.reviewOnly !== false && !["delivered", "stopped", "stuck"].includes(q.state)) {
      const tasks = tasksOf(q)
      const reviewOnly = reviewDecision(q, tasks)
      if (q.reviewOnly === undefined && reviewOnly !== undefined) q = writeQuest(q, { reviewOnly })
      const why = reviewOnly && reviewProblem(q, tasks)
      if (why) { stuck(q, why, "plans"); continue }
    }
    const undo = q.undo?.state
    if (undo === "looking" || undo === "taking" || undo === "bringing") {
      undoTick(q)
      // While Git takes it out or brings it back, its branches and folders are not cleared away.
      if (undo !== "looking") continue
    }
    if (q.state === "delivered" || q.state === "stopped") {
      if ((q.questions ?? []).some(x => x.state === "open")) {
        closeQuestions(q, q.state === "delivered" ? "The quest is delivered." : "The quest was stopped.")
      }
      // After many tries it is left as it is, and the conversation is told once.
      if (!q.cleaned) {
        dispatchEnd(q)
      }
      else if (!q.cleanup) once("end-old", () => sweepOld(q), () => {})
      else if (!manualOnly && needsCheckRecheck(q)) once(`check-recheck ${q.id}`, () => recheckOldCheck(q), () => {})
    } else {
      if (q.state === "stuck" && q.voiceHold) continue
      q = reviewRepairQuestions(q) as Kept
      tickQuest(q)
      if (q.state === "stuck") {
        const project = get("project", q.project)
        if (project?.live && timedOut(q))
          once(`verify ${project.id} ${q.commit}`, () => reconcileTimeout(project, q), () => {})
        if (stuckHelp.on && !recovering.has(q.id) && !checkingDelivery(q.id)) stuckTick(q)
      } else if (q.state === "push?") {
      if (get("project", q.project) && q.commit && q.notice?.commit !== q.commit) {
        const commit = q.commit
        once(
          `notice ${q.id} ${commit}`,
          () => step(q),
          (_why, n) => {
            if (n < noticeTiming.tries) return
            const cur = fresh(q)
            if (!cur || cur.state !== "push?" || cur.commit !== commit) return
            save("quest", { ...cur, notice: unsureNotice(commit, "Could not read the changes from Git.") } as Kept)
          },
          n => Math.min(noticeTiming.maxMs, noticeTiming.baseMs * 2 ** n),
        )
      }
      } else if (["posted", "planning", "working", "judging", "pushing", "going", "paused"].includes(q.state)) {
        runQuest(q.id)
      }
    }
  }
  for (const id of landWaits.keys()) if (get("project", id)?.archived) landWaits.delete(id)
  // What is nearest to going live comes first in the workshop.
  const open = all("project").filter(p => !p.archived)
  for (const p of open) turnTick(p)
  for (const p of open) landTick(p)
  for (const p of open) testTick(p)
  if (manualOnly) return
  for (const p of open) {
    afterTick(p)
    if (p.live) once(`reconcile ${p.id}`, () => reconcileLive(p), () => {})
    if (p.backCheck) once(`back ${p.id}`, () => backTick(p), () => {})
    else if (p.live && !p.tried && !liveTries.size && (all("quest") as Kept[]).some(q => q.project === p.id && (q.state === "working" || q.state === "judging"))) once(`look ${p.id}`, () => baseline(p), () => {})
  }
  slowWatchTick(
    (key, fn) => once(key, fn, () => {}),
    (cur, hCase) => {
      if (hCase.step === "plan" && cur.state === "planning" && cur.leader && !cur.leader.ended && (!hCase.thread || cur.leader.thread === hCase.thread)) {
        wakeQuest(cur.id)
      } else if ((hCase.step === "build" || hCase.step === "repair") && cur.state === "working" && hCase.n !== undefined) {
        const t = tasksOf(cur).find(x => x.n === hCase.n) as KeptTask | undefined
        if (t && t.state === "running" && t.run && !t.run.ended && (!hCase.thread || t.run.thread === hCase.thread)) {
          wakeTask(cur.id, t.id)
        }
      }
    },
  )
}

export async function engine(): Promise<never> {
  for (;;) {
    if (!engineHalted) tick()
    await ended(TICK_MS)
  }
}
