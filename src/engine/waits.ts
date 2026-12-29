/** What a quest waits for, and how it says so. */
import type { Wait } from "../models.ts"
import { WORKER_QUEUE, workerChecking } from "../status/shared.ts"
import { isRecoveryReviewWait, isTechnicalHold } from "../recovery-hold.ts"
import { openWait } from "../status.ts"
import { get } from "../store.ts"
import { stepIsHeld } from "../stuck.ts"
import type { Project, Quest } from "../types.ts"
import { classifyWait, nextQuestWait } from "../waits.ts"
import { type Kept, type KeptTask, tasksOf, fresh } from "./kept.ts"
import { type Event, writeQuest, move, times } from "./record.ts"
import { short, about } from "./say.ts"
import { attemptKey, checking } from "./worker-start.ts"
import { activeLaunchBackoff } from "./launch-backoff.ts"
import { failedRepairWait, reviewWait } from "./failed-repair-wait.ts"
import { pickupHold } from "./parked-pickup.ts"
import { previousWorkerWait, queuedWait } from "./worker-terminal.ts"
import { decisionFor, isDispatching } from "./threads.ts"

export const MEASURING = "The servers are being measured."

export const taskWaits = new Map<string, Wait>()
export const sameWants = (a: Quest["wants"], b: Quest["wants"]) =>
  a === b || (!!a && !!b && a.tier === b.tier && a.model === b.model && a.models.length === b.models.length
    && a.models.every((x, i) => x.model === b.models[i]?.model && x.until === b.models[i]?.until))
export const sameWait = (q: Quest, w: Wait) => q.why === w.wait && sameWants(q.wants, w.wants)

const launchCheck = (server: string) => checking(/^[\w.-]+$/.test(server) ? server : "the original server")

function hasDispatchingStart(q: Kept) {
  if (q.state === "planning") return !!q.workerStart && !q.leader && !stepIsHeld(q, "leader") && isDispatching(attemptKey(q))
  if (q.state === "working") return (tasksOf(q) as KeptTask[]).some(t =>
    t.state === "waiting" && !!t.workerStart && isDispatching(attemptKey(q, t)))
  return false
}

/** A saved launch belongs to its original worker. Only fresh tasks need a model decision. */
export function currentWait(p: Project, q: Kept): Wait | undefined {
  if ((!q.anyway && q.behind?.length) || q.resuming) return
  if (q.state === "planning") {
    const start = q.workerStart
    if (start && !q.leader && !stepIsHeld(q, "leader")) {
      return isDispatching(attemptKey(q)) ? undefined : launchCheck(start.server)
    }
    return
  }
  if (q.state !== "working") return
  const tasks = tasksOf(q) as KeptTask[]
  const done = (n: number) => tasks.find(t => t.n === n)?.state === "done"
  // Missing evidence for one repair must not hide a decision another task needs.
  let technical: Wait | undefined
  const held = new Set<string>()
  const hold = (t: KeptTask, w: Wait) => { technical ??= w; held.add(t.id) }
  for (const t of tasks) {
    if (t.state === "waiting" && t.parked && !t.workerStart && t.after.every(done) && !stepIsHeld(q, "task", t.n)) {
      const repair = failedRepairWait(p, q, t, pickupHold(q, t))
      if (repair && !isTechnicalHold(repair.wait)) return repair
      if (repair) { hold(t, repair); continue }
    }
    const recovery = t.providerRecovery
    if (t.state === "running" && recovery?.why && recovery.thread === t.run?.thread) {
      if (recovery.phase === "blocked" && (recovery.attempts >= 3 || isRecoveryReviewWait(recovery.why)))
        return { wait: recovery.why, cause: "owner", owner: true }
      return { wait: recovery.why, cause: recovery.phase === "waiting" ? "limit" : "room" }
    }
    if (t.state === "waiting" && !t.workerStart && recovery?.why &&
        (recovery.phase !== "waiting" || (recovery.retryAt ?? 0) > Date.now())) {
      if (recovery.phase === "blocked" && (recovery.attempts >= 3 || isRecoveryReviewWait(recovery.why))) {
        const review = reviewWait(q, t, recovery.why)
        if (review.owner) return review
        hold(t, review)
        continue
      }
      return { wait: recovery.why, cause: "room" }
    }
  }
  let owner: Wait | undefined, pending: Wait | undefined, queued: Wait | undefined
  let model: Wait | undefined, other: Wait | undefined
  for (const t of tasks) {
    if (t.state === "done" || t.state === "stuck") { taskWaits.delete(t.id); continue }
    if (held.has(t.id)) continue
    const w = taskWaits.get(t.id)
    if (t.state === "waiting") {
      if (!t.after.every(done) || stepIsHeld(q, "task", t.n)) continue
      const heldTurn = (t.workerStart || t.parked?.verifyTerminal) && queuedWait(t)
      if (heldTurn) {
        pending ??= heldTurn
        continue
      }
      if (t.workerStart) {
        if (!isDispatching(attemptKey(q, t))) pending ??= launchCheck(t.workerStart.server)
        continue
      }
      const pickup = pickupHold(q, t)
      if (pickup) {
        if (pickup.owner || pickup.cause === "owner") owner ??= pickup
        else other ??= pickup
        continue
      }
      const cancelWait = activeLaunchBackoff(attemptKey(q, t))
      if (cancelWait) {
        if (cancelWait.owner || cancelWait.cause === "owner") owner ??= cancelWait
        else other ??= cancelWait
        continue
      }
      if (t.parked?.verifyTerminal && w?.wait === previousWorkerWait.wait) {
        pending ??= previousWorkerWait
        continue
      }
      const m = decisionFor(p, q, t)
      if ("wait" in m) {
        if (m.wants) return m
        if (m.owner || m.cause === "owner") owner ??= m
        else model ??= m
      }
      if (w?.wait === WORKER_QUEUE) queued ??= w
    }
    if (!w || workerChecking(w.wait) || w.wait === WORKER_QUEUE) continue
    if (w.owner || w.cause === "owner") owner ??= w
    else other ??= w
  }
  return owner ?? technical ?? pending ?? queued ?? model ?? other
}

export function wait(q: Quest | undefined, w: Wait | string, taskId?: string) {
  if (!q || get("project", q.project)?.archived) return
  const x: Wait = typeof w === "string" ? { wait: w, owner: false } : w
  // Right after a start nothing is known yet, which is nothing to show.
  if (x.wait.endsWith(MEASURING)) return
  // A check lives only as long as its saved intent, never in the transient cache.
  const check = x.wait.startsWith("Checking whether the agent started on ")
  if (taskId) {
    if (check) taskWaits.delete(taskId)
    else taskWaits.set(taskId, x)
  }
  const now = fresh(q)
  if (!now || (now.state === "stuck" && now.voiceHold)) return
  const p = get("project", now.project)
  const selected = x.cause === "owner" || x.wants ? x : p && currentWait(p, now)
  if (!selected && (check || (taskId && x.wait === WORKER_QUEUE))) return
  const chosen = selected ?? x
  const info = classifyWait(now, chosen, get("settings", "main"))
  const wState = nextQuestWait(now, info)
  const cur = openWait(now)
  const ev: Event[] = !cur.open || cur.cause !== chosen.cause
    ? [{ what: "waits", ...(chosen.cause && { cause: chosen.cause }), why: chosen.wait }]
    : []
  if (sameWait(now, chosen) && !ev.length && !wState.changed && now.wait) return
  move(now, { why: chosen.wait, wants: chosen.wants, wait: wState.wait, waitSeq: wState.waitSeq }, ...ev)
}

// --- Git ---
// Git helpers live in src/git.ts and are re-exported above.

export const GIT_AUTH = /permission denied|authentication failed|could not read username|repository not found/i

/** A Git wait gets cause "owner" when the error is about rights, sign-in, or no allowed server; offline own servers become "room"; other Git errors stay "git". */
export function gitWait(err: string): Wait {
  if (err === MEASURING) return { wait: MEASURING }
  if (/allows no server that is on/i.test(err)) return { wait: err, cause: "owner", owner: true }
  if (/no own server(?: that this workspace may use)? answers/i.test(err)) return { wait: "No server answers.", cause: "room" }
  const owner = GIT_AUTH.test(err)
  return { wait: `Git waits: ${err}`, cause: owner ? "owner" : "git", ...(owner && { owner: true }) }
}

export function updateQuestWait(p: Project, q: Quest, ...events: Event[]) {
  const nq = fresh(q)
  if (!nq) return
  if ((!nq.anyway && nq.behind?.length) || nq.resuming) {
    if (events.length) writeQuest(nq, {}, ...events)
    return
  }
  const still = currentWait(p, nq)
  const cur = openWait(nq)
  if (!still) {
    if (nq.wait?.key === "worker:checking" && hasDispatchingStart(nq)) {
      if (events.length) writeQuest(nq, {}, ...events)
      return
    }
    const close: Event[] = cur.open ? [{ what: "on" }] : []
    const allEv = [...close, ...events]
    if (nq.why || nq.wants || nq.wait || allEv.length) writeQuest(nq, { why: undefined }, ...allEv)
  } else {
    const info = classifyWait(nq, still, get("settings", "main"))
    const wState = nextQuestWait(nq, info)
    const waitEv: Event[] = !cur.open || cur.cause !== still.cause
      ? [{ what: "waits", ...(still.cause && { cause: still.cause }), why: still.wait }]
      : []
    const allEv = [...events, ...waitEv]
    if (!sameWait(nq, still) || allEv.length || wState.changed || !nq.wait) {
      writeQuest(nq, { why: still.wait, wants: still.wants, wait: wState.wait, waitSeq: wState.waitSeq }, ...allEv)
    }
  }
}
