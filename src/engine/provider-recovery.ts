import { openQuestionForThread, unheard, unsentAnswerForThread } from "../ask.ts"
import { canCarryWords, effectiveHeard } from "../ask-run.ts"
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { overloaded } from "../model-capacity.ts"
import { spent } from "../models.ts"
import { limitModelOf } from "../small.ts"
import { isRecoveryReviewWait } from "../recovery-hold.ts"
import { confirmWrite, get, newId, save, taskForQuest } from "../store.ts"
import { stepIsHeld } from "../stuck.ts"
import { look, type Look } from "../t3.ts"
import type { ProviderSignal } from "../provider-signal.ts"
import type { Project } from "../types.ts"
import { clean, fresh, type Kept, type KeptTask } from "./kept.ts"
import { savedCopy } from "./owned-handoff.ts"
import { record } from "./record.ts"
import { over, sending } from "./threads.ts"
import { taskWaits, updateQuestWait, wait } from "./waits.ts"
import { pickupHold } from "./parked-pickup.ts"
import { matchingRepairClaim } from "./failed-repair.ts"
import { protectedWait, reviewWait } from "./failed-repair-wait.ts"
import { blockedWait } from "./provider-wait.ts"
import { reconcileWriter, repairReceipt, type RecoveryClaim } from "./worker-ownership.ts"

type Recovery = RecoveryClaim
const backoff = (attempts: number) => 15_000 * 2 ** Math.max(0, attempts - 1)
const active = new Set<string>()

function current(p: Project, q: Kept, t: KeptTask) {
  const now = fresh(q), project = get("project", p.id), r = t.run
  return !!r && taskForQuest(q.id, t.id) === t && !t.workerStart && now?.project === p.id &&
    now.starts === q.starts && now.state === "working" && !now.resuming && !stepIsHeld(now, "task", t.n) &&
    project && !project.archived && project.url === p.url && project.branch === p.branch &&
    !sending.has(r.thread) && !openQuestionForThread(now, r.thread) && !unsentAnswerForThread(now, r.thread) &&
    !unsentCorrectionForThread(now, r.thread) && (r.ended || !unheard(now, effectiveHeard(t, r)).length ||
      (canCarryWords(now, t, r) && now.words === q.words && now.wordsCut === q.wordsCut))
}

export function progress(p: Project, q: Kept, t: KeptTask) {
  if (!t.providerRecovery || taskForQuest(q.id, t.id) !== t) return t
  const next = save("task", { ...t, providerRecovery: undefined } as KeptTask) as KeptTask
  taskWaits.delete(t.id)
  updateQuestWait(p, q)
  return next
}

function store(t: KeptTask, providerRecovery: Recovery) {
  return save("task", { ...t, providerRecovery } as KeptTask) as KeptTask
}

export function quotaWait(p: Project, q: Kept, t: KeptTask, why: string, retryAt?: number, rolling = false, signal?: ProviderSignal) {
  if (!current(p, q, t) || !t.run) return
  const old = t.providerRecovery
  if (old && (old.stop || old.phase !== "waiting" || old.thread !== t.run.thread || old.started !== t.run.started))
    return wait(q, old.why, t.id)
  if (retryAt && Number.isFinite(new Date(retryAt).getTime())) {
    const deadline = new Date(retryAt).toISOString()
    if (!why.includes(deadline)) why += ` Retry at ${deadline}.`
  }
  const now = Date.now()
  // Stop pick() from dispatching concurrent quests into the same 429'd or exhausted model.
  if (signal?.kind === "quota") {
    const model = limitModelOf(t.run)
    if (signal.failureClass === "usage_limit") {
      spent(model, retryAt && retryAt > now ? `resets at ${new Date(retryAt).toISOString()}` : "You hit your usage limit.")
    } else if (signal.reason === "HTTP 429") {
      const hasReset = !!retryAt && retryAt > now && (!signal.retryDelayMs || Math.abs(retryAt - (signal.at + signal.retryDelayMs)) > 2_000)
      if (hasReset) spent(model, `resets at ${new Date(retryAt).toISOString()}`)
      else overloaded(model)
    } else if (retryAt && retryAt > now) {
      spent(model, `resets at ${new Date(retryAt).toISOString()}`)
    }
  }
  const unchangedWait = old?.thread === t.run.thread && old.phase === "waiting" && old.why === why && old.retryAt === retryAt && !!old.rolling === rolling
  if (!unchangedWait) {
    store(t, { attempts: old?.attempts ?? 0, phase: "waiting", why, retryAt, rolling, providerRetryAt: retryAt, providerWhy: why, thread: t.run.thread, started: t.run.started })
  }
  const prevLast = fresh(q)?.events?.at(-1)
  wait(q, why, t.id)
  const latest = fresh(q)
  const last = latest?.events?.at(-1)
  if (latest && last && last !== prevLast && last.what === "waits" && (!last.model || !last.server)) {
    const events = [...(latest.events ?? [])]
    events[events.length - 1] = { ...last, model: t.run.model, server: t.run.server }
    save("quest", { ...latest, events })
  }
}

/** The task snapshot is the in-process compare-and-set. Only a confirmed claim
 * may touch the worker. A crash after preservation requires a fresh inspection. */
export async function recoverProvider(p: Project, q: Kept, t: KeptTask, why: string, signal?: ProviderSignal, quota?: Look, said?: string) {
  const r = t.run, old = t.providerRecovery
  if (!r || active.has(t.id) || !current(p, q, t)) return
  const queued = t.state === "waiting" && !!r.ended
  if (!queued && (t.state !== "running" || r.ended)) return
  const repair = queued && !!(t.failedRepair || t.repairEvidence || repairReceipt(t))
  if (repair && old && !matchingRepairClaim(t)) {
    const reason = old.stop ? "The previous worker stop was denied or unconfirmed. Keep its repair protected."
      : t.repairEvidence?.reason || "The saved worker claim does not match this failed repair."
    return void wait(q, protectedWait(q, t, reason + " Keep the refs and request a read-only ownership review."), t.id)
  }
  if (old && (old.thread !== r.thread || old.started !== r.started ||
      (old.server && old.server !== r.server) || (old.branch && old.branch !== r.branch))) return
  const hold = repair && pickupHold(q, t)
  if (hold) return void wait(q, hold.owner ? protectedWait(q, t, hold.wait) : hold, t.id)
  const stalled = !queued && signal?.kind === "stalled" && signal.at >= r.started && signal.runCount > (r.seenCount ?? 0)
  const deadline = old?.retryAt ?? (!queued && old?.phase === "waiting" ? old.providerRetryAt : undefined)
  if (old && deadline && deadline > Date.now() && !(old.rolling && stalled)) return void wait(q, old.why, t.id)
  const attempts = old?.attempts ?? 0
  // A lost reply may mean that the stop was sent. Never send it again.
  const previousStop = old?.stop ?? (old?.phase === "preserving" ? "unconfirmed" : undefined)
  if (!Number.isSafeInteger(attempts) || attempts < 0 || attempts > 3 || (!queued && attempts === 3)) {
    const reason = why.startsWith("Automatic recovery stopped") ? why : `Automatic recovery stopped after three attempts. ${why}`
    if (old?.why !== reason) store(t, { ...old, attempts, phase: "blocked", why: reason, thread: r.thread, started: r.started })
    return void wait(q, { wait: reason, cause: "owner", owner: true }, t.id)
  }
  active.add(t.id)
  try {
    const claim: Recovery = { attempts, phase: "checking", why: previousStop && old?.why || why, stop: previousStop,
      ...(repairReceipt(t) && { failedRepair: repairReceipt(t), saved: old?.saved }),
      server: r.server, branch: r.branch, runId: old?.runId,
      providerWhy: previousStop ? old?.providerWhy : stalled ? why : old?.providerWhy,
      providerRetryAt: previousStop ? old?.providerRetryAt : stalled ? signal.retryAt : old?.providerRetryAt,
      thread: r.thread, started: r.started, token: old?.token ?? newId() }
    // Inspect the original reservation in place. Even a well-formed claim
    // can belong to another fingerprint. Never rewrite it to pass inspection.
    let task = repair && old ? t : store(t, { ...claim })
    const owns = () => current(p, q, task) && task.providerRecovery?.token === claim.token
    const confirm = async () => {
      try { await confirmWrite("task", t.id) }
      catch {
        if (owns()) wait(q, "Waiting for storage to confirm worker recovery.", t.id)
        return false
      }
      return owns()
    }
    const block = (reason: string) => {
      if (!owns()) return
      if (previousStop && old?.phase === "blocked") reason = old.why
      else if (claim.stop || claim.providerWhy) reason = blockedWait(claim, reason)
      store(task, { ...claim, phase: "blocked", why: reason, retryAt: Date.now() + backoff(attempts) })
      wait(q, isRecoveryReviewWait(reason) ? reviewWait(q, t, reason) : reason, t.id)
    }
    const refresh = async () => {
      if (!owns()) throw new Error("Worker recovery changed.")
    }
    if (!await confirm() || !owns()) return
    let report = await reconcileWriter(p, fresh(q)!, task, "inspect", refresh, quota)
    if (!owns()) return
    if (report.invalidClaim) return void wait(q, protectedWait(q, t, report.why), t.id)
    if (report.stop) {
      claim.stop = report.stop
      return block(report.why)
    }
    const original = report.evidence.find(e => e.thread === r.thread && e.server === r.server)
    // A timed-out task can have a completed follow-up. It must pass a fresh
    // terminal check and gets a new pickup branch for the exact revision.
    if (queued && !attempts && task.parked?.verifyTerminal && original?.active === false) claim.runId = original.runId
    if (claim.runId && original?.runId && claim.runId !== original.runId) return block("The worker turn changed.")
    claim.runId ??= original?.runId
    // Inspection can identify a terminal worker whose files still need saving.
    // Only reconciliation itself can grant clearance, including after a crash.
    const terminal = original?.active === false && original.runId && !original.saved &&
      ["completed", "interrupted", "failed", "cancelled", "stopped"].includes(original.status)
    if (report.state !== "clear" && !terminal && !(stalled && report.state === "owned" && !previousStop))
      return block(report.why)
    if (report.state !== "clear") {
      const stop = stalled && !previousStop && original?.active === true
      if (stop) {
        const live = await look(r, true).catch(() => undefined)
        if (!owns()) return
        if (live?.state !== "busy" || live.provider?.kind !== "stalled" ||
            live.provider.runCount !== signal.runCount || live.provider.at < signal.at)
          return block("The provider retry changed. Checking the worker again.")
      }
      task = store(task, { ...claim, phase: "preserving" })
      if (!await confirm() || !owns()) return
      report = await reconcileWriter(p, fresh(q)!, task, stop ? "recover-stalled" : "recover", refresh, quota)
      if (!owns()) return
      if (report.stop || report.state !== "clear") {
        claim.stop = report.stop ?? (stop ? "unconfirmed" : previousStop)
        return block(report.why)
      }
    }
    const writer = report.evidence.find(e => e.thread === r.thread && e.server === r.server)
    const receipt = queued && task.parked?.verifyTerminal && writer?.status === "asleep" && savedCopy(p, task)
    if (!writer?.saved || writer.active !== false || writer.blocker || writer.started !== r.started ||
        writer.branch !== r.branch || (receipt ? writer.saved !== receipt : !writer.runId || writer.runId !== claim.runId) ||
        (report.runId && report.runId !== writer.runId)) return block("Waiting for verified termination and saved edits on the original turn.")
    const saved = writer.saved
    claim.stop = undefined
    if (queued) {
      if (task.parked?.snapshot && task.parked.snapshot !== saved)
        return block("The saved worker edits changed. Checking the original checkout.")
      if (repair && !report.failedRepair) return block("Missing verified failed repair evidence.")
      if (report.failedRepair) {
        if (!report.stillClear?.()) return block("Repair ownership changed during verification.")
        // Reserve once per failed turn. Restarts after pickup reuse this same
        // reservation. Pickup failures and proven-empty starts share the cap.
        if (!claim.failedRepair) {
          claim.attempts++
          claim.failedRepair = report.failedRepair
        }
        if (claim.failedRepair !== report.failedRepair || (claim.saved && claim.saved !== saved))
          return block("The saved repair changed. Check its original turn.")
      }
      claim.saved = saved
      task = store(task, { ...claim, phase: "waiting", why: "" })
      if (!await confirm() || !owns()) return
      if (report.failedRepair) {
        const confirmed = await reconcileWriter(p, fresh(q)!, task, "inspect")
        if (!owns()) return
        if (confirmed.state !== "clear" || confirmed.failedRepair !== report.failedRepair || !confirmed.stillClear?.())
          return block(confirmed.state === "blocked" ? confirmed.why : "Repair ownership changed after reservation.")
      }
      return task
    }
    why = claim.providerWhy ?? why
    const retryAt = Date.now() + backoff(attempts + 1)
    const reason = `${why} Waiting to retry (attempt ${attempts + 1} of 3).`
    task = save("task", { ...task, state: "waiting", run: over(r), tries: Math.max(0, task.tries - 1),
      parked: { thread: r.thread, branch: r.branch, from: r.server, why, snapshot: saved, verifyTerminal: true,
        ...(said?.trim() && { said: clean(said, 1_500) }) }, retryRun: undefined,
      providerRecovery: { ...claim, phase: "waiting", attempts: attempts + 1, why: reason, retryAt } } as KeptTask) as KeptTask
    if (!await confirm() || !owns()) return
    // Provider retries have their own budget. Do not open an unrelated missing-answer case.
    const cause = /429|quota|limit/i.test(why) ? "limit" : "server"
    record(fresh(q)!, { what: "lost", who: "task", n: t.n, server: r.server, model: r.model, cause, why })
    wait(q, reason, t.id)
  } finally {
    active.delete(t.id)
  }
}
