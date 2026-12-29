import { ownedMergeReady, proveOwnedMerge } from "./owned-merge.ts"
import { currentRepair } from "./unsent-repair.ts"
import { queueCollision, verifyCollision } from "./collision-retry.ts"
import { interruptScoutCheck, missingScout } from "./scout-recovery.ts"
import { recoverObstruction } from "./legacy-obstruction.ts"
import { interruptLegacyCheck, legacyUnclaimed, lookupReceipt, originOf } from "./legacy-start.ts"
import { openQuestionForThread, unsentAnswerForThread, wordsTotal } from "../ask.ts"
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { sending } from "../thread-sending.ts"
import { precheckSiblingStart, validateSiblingStart } from "./borrowed-run.ts"
import { pickupAllowed, pickupHold, repairPickup, workerRepairs } from "./parked-pickup.ts"
import { savedCopy, sourceGone } from "./owned-handoff.ts"
import { reconcileWriter, repairReceipt } from "./worker-ownership.ts"
import { isIll } from "../ill.ts"
import type { Wait } from "../models.ts"
import { rentOf } from "../rent-money.ts"
import { crowd, rentedCan, room, takes } from "../servers.ts"
import { confirmWrite, get, newId, save, StorageUnconfirmed } from "../store.ts"
import { stepIsHeld } from "../stuck.ts"
import * as t3 from "../t3.ts"
import type { Project, Run, Server, Task } from "../types.ts"
import type { Kept, KeptTask } from "./kept.ts"
import { readableWorker, terminalRevision, previousWorkerWait } from "./worker-terminal.ts"

export type Selection = Pick<Task, "model" | "modelSource" | "modelWhy" | "rule" | "stands">
export type WorkerStart = Pick<Run, "server" | "model" | "here" | "picked" | "went"> & {
  origin?: string
  lookupReceipt?: string
  phase?: "lookup" | "submit"
  key: string
  token: string
  title: string
  branch: string
  base: string
  had: number
  fields?: Selection
}

// Model, host, title and current permissions are deliberately absent from this key.
export function attemptKey(q: Kept, t?: KeptTask) {
  return JSON.stringify([q.project, q.id, q.starts ?? 0, t
    ? [t.id, t.role, t.tries, t.run?.thread, t.branchRetry ?? 0] : "leader"])
}

export const checking = (server: string): Wait => ({
  wait: `Checking whether the agent started on ${server}. Waiting for a matching thread before continuing.`, cause: "room",
})

export function workerSlot(p: Project, q: Kept, t?: KeptTask) {
  const key = attemptKey(q, t)
  let expected = t
  const quest = () => get("quest", q.id) as Kept | undefined
  const task = () => t && get("task", t.id) as KeptTask | undefined
  const pending = () => (t ? task() : quest())?.workerStart
  function current() {
    const now = quest(), part = task(), project = get("project", p.id)
    if (!project || project.archived || project.url !== p.url || project.branch !== p.branch ||
        !now || now.project !== p.id || now.resuming || attemptKey(now, part) !== key) return false
    return t ? now.state === "working" && !!part && part.quest === q.id && part.state === "waiting" && part.n === t.n
      && part.brief === t.brief && part.title === t.title && part.parked?.thread === t.parked?.thread
      && !stepIsHeld(now, "task", part.n)
      : now.state === "planning" && !now.leader && !stepIsHeld(now, "leader")
  }
  const unchanged = () => task() === expected && current()
  function eligible(s: Server, model: string) {
    const project = get("project", p.id), server = get("server", s.id)
    // Placement already counted the reservation. Recheck the measurement
    // without charging the last available slot for this start a second time.
    if (!project || !server?.on || originOf(server, p) !== originOf(s, p)) return false
    const load = crowd(server.id, q.id)
    return room(server, q.id, { ...load, memoryPending: Math.max(0, load.memoryPending - 1) }) > 0
      && takes(project, server) && !isIll(server, p.id)
      && (!server.rented || (server.rented.state === "awake" && !server.rented.drain
        && rentedCan(model) && rentOf(p.id).use !== "tests"))
  }
  type Repairs = { workerRepairs?: { key: string; count: number } }
  function repairs() {
    const part = task()
    if (part && repairReceipt(part)) return workerRepairs(quest() ?? q, part)
    const saved = ((t ? task() : quest()) as Repairs | undefined)?.workerRepairs
    return saved?.key === key ? saved.count : 0
  }
  function write(workerStart?: WorkerStart, retry = false, siblingCancelled?: string) {
    const update = { workerStart, ...(retry && { workerRepairs: { key, count: repairs() + 1,
      ...(t?.role === "scout" && pending()?.phase === "submit" && { scoutQueuedAt: Date.now() }) } }) }
    const part = task(), now = quest()
    if (part) {
      // Only our own intent writes may advance the queued task snapshot.
      const next = save("task", { ...part, ...update, ...(siblingCancelled && { siblingCancelled }) } as KeptTask)
      if (part === expected) expected = next
    } else if (!t && now) save("quest", { ...now, ...update } as Kept)
  }
  const confirm = () => t ? confirmWrite("task", t.id) : confirmWrite("quest", q.id)
  function submission(data: Omit<WorkerStart, "key" | "token" | "phase" | "origin" | "lookupReceipt">, allowed: () => boolean) {
    const server = get("server", data.server)
    const origin = server && originOf(server, p)
    const record: WorkerStart = { ...data, key, token: newId(), origin }
    let submitted = false, stoppedByGuard = false, confirmed = false
    let stillClear: (() => boolean) | undefined
    const owns = () => pending() === record
    const valid = () => {
      const recovery = task()?.providerRecovery
      if (t?.parked) {
        const now = quest()
        if (!now || wordsTotal(now) !== wordsTotal(q) || !pickupAllowed(now, t) ||
            ((repairReceipt(t) || t.parked.siblingMerge || t.parked.ownedMerge) && pickupHold(now, t))) return false
      }
      if (t?.collisionRetry && t.parked) {
        const now = quest(), part = task()
        if (!now || !part || !currentRepair(p, now, part)) return false
      }
      if (t?.run && !recovery) return false
      if (recovery && (!recovery.token || recovery.token !== t?.providerRecovery?.token ||
          recovery.phase !== "waiting" || recovery.why || (recovery.retryAt ?? 0) > Date.now())) return false
      if (recovery && t?.run) {
        const now = quest(), thread = t.run.thread
        if (!now || !t.run.ended || recovery.stop || recovery.thread !== thread || recovery.started !== t.run.started ||
            recovery.server !== t.run.server || recovery.branch !== t.run.branch ||
            (!recovery.runId && !(t.parked?.verifyTerminal && savedCopy(p, t))) ||
            wordsTotal(now) !== data.had || sending.has(thread) || openQuestionForThread(now, thread) ||
            unsentAnswerForThread(now, thread) || unsentCorrectionForThread(now, thread)) return false
      }
      const latest = get("server", record.server)
      return !!latest && originOf(latest, p) === origin && unchanged() && (owns() || (!submitted && !pending()))
    }
    let sibling: { current: () => boolean; retired: boolean } | undefined
    const guard = () => {
      const ok = valid() && allowed() && (!stillClear || stillClear()) && (!sibling || sibling.current())
      if (!ok) stoppedByGuard = true
      return ok
    }
    const uncertain = async () => {
      if (t?.collisionRetry && !submitted) return false
      if (!record.phase && !pending() && unchanged() && valid()) {
        record.phase = "lookup"
        record.lookupReceipt = lookupReceipt(record)
        write(record)
        await confirm()
      }
      return owns() && valid()
    }
    const cancel = (beforeSend = false) => {
      if (!owns()) return
      // Publish the positive cancellation evidence atomically with the clear.
      // A refusal, an interrupted transport or a replaced intent cannot mint it.
      const proved = confirmed && beforeSend && (!submitted || stoppedByGuard) && t?.parked?.siblingMerge &&
        record.phase === "submit" && task() === expected
      write(undefined, false, proved ? record.token : undefined)
    }
    async function beforeLookup() {
      const part = task()
      if (part?.parked?.ownedMerge) {
        const now = quest()
        if (!now || !ownedMergeReady(p, now, part)) throw new t3.SendCancelled("The completed repair history changed.")
      }
      if (part?.parked?.siblingMerge) {
        const now = quest()
        if (!now) throw new t3.SendCancelled("The worker assignment changed.")
        const hold = pickupHold(now, part)
        if (hold) throw new t3.SendCancelled(hold.wait)
        const why = precheckSiblingStart(p, now, part)
        if (why) throw new t3.SendCancelled(why)
      }
      if (record.phase || pending() || !guard()) throw new t3.SendCancelled("The worker assignment changed.")
    }
    async function beforeSubmit() {
      let confirmCommand: (() => Promise<boolean>) | undefined
      if (t?.parked?.siblingMerge) {
        const now = quest()
        if (!now) throw new t3.SendCancelled("The worker assignment changed.")
        const hold = pickupHold(now, t)
        if (hold) throw new t3.SendCancelled(hold.wait)
      }
      if (record.phase || pending() || !guard()) throw new t3.SendCancelled("The worker assignment changed.")
      if (t?.providerRecovery) {
        // Pickup and prompt preparation can outlive a change of ownership.
        const report = await reconcileWriter(p, quest()!, t, "inspect")
        if (report.state !== "clear") throw new t3.SendCancelled(report.why)
        confirmCommand = report.confirmCommand
        const saved = t.parked?.snapshot ?? t.providerRecovery.saved
        // A sleeping worker cannot report a live run ID. Use the same verified
        // receipt as pickup, then recheck the revision after persisting intent.
        const verified = !saved || report.evidence.some(e => e.thread === t.run?.thread && e.saved === saved &&
          (e.status === "asleep" ? t.parked?.verifyTerminal && e.active === false && e.server === t.run.server &&
            e.branch === t.run.branch && e.started === t.run.started && savedCopy(p, t) === saved
            : e.runId === t.providerRecovery?.runId))
        if (pending() || !guard() || !verified)
          throw new t3.SendCancelled("The worker assignment changed.")
      }
      const repair = t && repairReceipt(t)
      if (repair && (record.base !== "origin/" + record.branch + "-parked" ||
          !await repairPickup(p, quest()!, t!, record.branch) || pending() || !guard()))
        throw new t3.SendCancelled("Check the verified repair pickup before starting.")
      if (t?.collisionRetry && (!await verifyCollision(p, t, record, guard) || pending() || !guard()))
        throw new t3.SendCancelled("Waiting to verify the original worker.")
      record.phase = "submit"
      write(record)
      try { await confirm() } catch (e) {
        if (e instanceof StorageUnconfirmed) throw new t3.LaunchUnsaved()
        throw new t3.SendCancelled("The saved worker start was replaced before it was sent.")
      }
      confirmed = true
      if (confirmCommand && (!owns() || !guard() || !await confirmCommand()))
        throw new t3.SendCancelled("The completed command or its checkout changed before submission.")
      if (repair) {
        if (!owns() || !guard())
          throw new t3.SendCancelled("The verified pickup or repair assignment changed.")
        const report = await reconcileWriter(p, quest()!, task()!, "inspect", undefined, undefined, record)
        if (report.state !== "clear" || report.failedRepair !== repair || !report.stillClear)
          throw new t3.SendCancelled(report.why)
        stillClear = report.stillClear
        if (!guard() || !await repairPickup(p, quest()!, t!, record.branch))
          throw new t3.SendCancelled("The saved repair or pickup branch changed before submission.")
      }
      if (t?.collisionRetry && !await verifyCollision(p, t, record, guard))
        throw new t3.SendCancelled("Waiting to verify the original worker.")
      if (t?.parked?.siblingMerge) {
        if (!owns() || !guard()) throw new t3.SendCancelled("The confirmed repair assignment changed.")
        const result = await validateSiblingStart(p, quest()!, t, record)
          .catch(() => ({ why: "Could not verify the saved repair history and remote branches." }))
        if ("why" in result) throw new t3.SendCancelled(result.why)
        sibling = result
      }
      if (t?.parked?.ownedMerge) {
        const part = task()
        if (!part || !owns() || !guard()) throw new t3.SendCancelled("The confirmed repair assignment changed.")
        const proof = await proveOwnedMerge(p, quest()!, part, record).catch(() => undefined)
        if (!proof || !proof.current()) throw new t3.SendCancelled("Check the original worker and completed repairs before starting.")
        stillClear = proof.current
      }
      if (t?.parked?.verifyTerminal) {
        const revision = await terminalRevision(p, t, true)
        if (!revision || !record.branch.endsWith(revision)) throw new t3.SendCancelled(previousWorkerWait.wait)
      }
      if (!owns() || !guard()) throw new t3.SendCancelled("The worker assignment changed.")
      submitted = true
    }
    return { guard, valid, beforeLookup, beforeSubmit, cancel, uncertain, submitted: () => submitted, token: record.token,
      refuseRetiredSibling: () => {
        if (!sibling?.retired || !submitted || !owns()) return false
        // A definite no-thread refusal ends this placement round. Charge
        // another placement to the same recovery budget, never a fresh key.
        write(undefined, true)
        return true
      },
      cancelledBeforeSend: () => !submitted || stoppedByGuard }
  }
  return { current, unchanged, eligible, submission, pending, repairs, retry: () => write(undefined, true) }
}

export type WorkerSlot = ReturnType<typeof workerSlot>

// A slower read must never overrule a newer probe of the same intent.
const probes = new WeakMap<WorkerStart, symbol>()
const PROBE_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const
type ProbeBackoff = { repairs: number; step: number; nextAt: number }
let probeBackoffs = new WeakMap<WorkerStart, ProbeBackoff>()

export function clearProbeBackoffs() { probeBackoffs = new WeakMap() }

function activeProbeBackoff(saved: WorkerStart, repairs: number, now: number) {
  const prev = probeBackoffs.get(saved)
  if (!prev) return undefined
  if (prev.repairs !== repairs) {
    probeBackoffs.delete(saved)
    return undefined
  }
  return now < prev.nextAt ? prev : undefined
}

function recordProbeBackoff(q: Kept, saved: WorkerStart, repairs: number, now: number) {
  const prev = probeBackoffs.get(saved)
  const sameAttempt = prev && prev.repairs === repairs
  const step = sameAttempt ? Math.min(prev.step + 1, PROBE_BACKOFF_MS.length - 1) : 0
  const waitMs = PROBE_BACKOFF_MS[step]!
  probeBackoffs.set(saved, { repairs, step, nextAt: now + waitMs })
  if (!sameAttempt || prev.step !== step) {
    console.warn(`Worker lookup unresolved for Q${q.n} ${saved.branch} on ${saved.server} (token ${saved.token.slice(0, 8)}); retrying in ${waitMs / 1000}s.`)
  }
}

export async function recoverWorker(p: Project, q: Kept, record: WorkerStart, t?: KeptTask): Promise<Run | Wait> {
  const slot = workerSlot(p, q, t), server = get("server", record.server), saved = slot.pending()
  const wait = checking(record.server)
  if (!saved) return wait
  if (record.key !== attemptKey(q, t) || JSON.stringify(saved) !== JSON.stringify(record)) return wait
  const repairs = slot.repairs()
  // Another candidate can still be in flight when a question arrives on the
  // parked thread. Recheck immediately before consuming any unsent retry.
  const heldPickup = () => {
    if (saved.phase !== "lookup" || !t?.parked || !t.providerRecovery?.saved) return false
    const latest = get("quest", q.id) as Kept | undefined
    return !latest || latest.wait?.owner || !slot.unchanged() || !pickupAllowed(latest, t)
  }
  // The lookup phase is stored only by a launch that was never submitted. When its
  // server is gone there is nothing to adopt, so another server may take the work.
  if (saved.phase === "lookup" && saved.origin && saved.lookupReceipt === lookupReceipt(saved) && !t?.collisionRetry &&
      slot.current() && (sourceGone({ server: saved.server, started: Infinity }) || (server && saved.origin !== originOf(server, p)))) {
    if (repairs + (t && repairReceipt(t) ? t.providerRecovery!.attempts : 0) >= 3)
      return { ...wait, wait: `${wait.wait} Three automatic retries have been used.`, cause: "owner", owner: true }
    if (heldPickup()) return wait
    slot.retry()
    return { wait: "The original worker has no matching launch. Returning to the queue.", cause: "room" }
  }
  if (!server || (server.rented && !readableWorker(server, p)) || !slot.current() || (saved.origin !== undefined && saved.origin !== originOf(server, p))) {
    interruptLegacyCheck(saved)
    interruptScoutCheck(saved)
    return wait
  }
  const origin = originOf(server, p)
  if (saved.phase === "lookup" && saved.lookupReceipt !== undefined && saved.lookupReceipt !== lookupReceipt(saved)) return wait
  if (activeProbeBackoff(saved, repairs, Date.now())) return wait
  const probe = Symbol()
  probes.set(saved, probe)
  const same = () => {
    const latest = get("server", saved.server)
    return probes.get(saved) === probe && slot.pending() === saved && slot.current() &&
      !!latest && (!latest.rented || readableWorker(latest, p)) && originOf(latest, p) === origin
  }
  const run = await t3.findWorkerStart(server, p, saved).catch(() => undefined)
  if (!same()) {
    if (probes.get(saved) === probe) {
      interruptLegacyCheck(saved)
      interruptScoutCheck(saved)
    }
    return wait
  }
  if (t?.parked?.ownedMerge && run && saved.phase !== "submit")
    return { wait: "An existing launch cannot belong to this unsent repair.", cause: "owner", owner: true }
  // A replacement intent is adoption-only, even if its lookup is empty.
  if (t?.collisionRetry && (saved.phase !== "submit" || !run)) {
    if (run === undefined) recordProbeBackoff(q, saved, repairs, Date.now())
    else probeBackoffs.delete(saved)
    return wait
  }
  if (run === undefined && t && saved.phase === "lookup" && await queueCollision(p, q, t, saved, same)) {
    probeBackoffs.delete(saved)
    return { wait: "The original worker has no matching launch. Returning to the queue.", cause: "room" }
  }
  if (!run && t && !saved.phase && await recoverObstruction(p, q, t, server, same)) {
    probeBackoffs.delete(saved)
    return { wait: "The original worker has no matching launch. Returning to the queue.", cause: "room" }
  }
  if (run !== null) interruptScoutCheck(saved)
  const scout = run === null && t && saved.phase === "submit" && await missingScout(p, q, t, server, saved, same)
  const legacy = !saved.phase && await legacyUnclaimed(server, p, saved, run === null, same)
  if (!same()) return wait
  if (run === null && (saved.phase === "lookup" || legacy || scout)) {
    const prior = t && repairReceipt(t) ? t.providerRecovery!.attempts : 0
    if (slot.repairs() + prior >= 3) {
      recordProbeBackoff(q, saved, repairs, Date.now())
      return { ...wait, wait: `${wait.wait} Three automatic retries have been used.`, cause: "owner", owner: true }
    }
    probeBackoffs.delete(saved)
    if (heldPickup()) return wait
    slot.retry()
    return { wait: "The original worker has no matching launch. Returning to the queue.", cause: "room" }
  }
  if (run === undefined || (run === null && saved.phase === "submit")) {
    recordProbeBackoff(q, saved, repairs, Date.now())
    return wait
  }
  probeBackoffs.delete(saved)
  if (!run || run.server !== saved.server || run.branch !== saved.branch) return wait
  return { ...run, here: saved.here, picked: saved.picked, went: saved.went }
}
