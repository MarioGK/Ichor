import { openQuestionForThread, unheard, unsentAnswerForThread } from "../ask.ts"
import { effectiveHeard } from "../ask-run.ts"
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { confirmWrite, get, newId, save, taskForQuest } from "../store.ts"
import { stepIsHeld } from "../stuck.ts"
import type { Project } from "../types.ts"
import { fresh, type Kept, type KeptTask } from "./kept.ts"
import { record } from "./record.ts"
import { over, sending } from "./threads.ts"
import { taskWaits, updateQuestWait, wait } from "./waits.ts"
import { reconcileWriter } from "./worker-ownership.ts"

type Recovery = NonNullable<KeptTask["providerRecovery"]>
const backoff = (attempts: number) => 15_000 * 2 ** Math.max(0, attempts - 1)
const active = new Set<string>()

function current(p: Project, q: Kept, t: KeptTask) {
  const now = fresh(q), project = get("project", p.id), r = t.run
  return !!r && taskForQuest(q.id, t.id) === t && !t.workerStart && now?.project === p.id &&
    now.starts === q.starts && now.state === "working" && !now.resuming && !stepIsHeld(now, "task", t.n) &&
    project && !project.archived && project.url === p.url && project.branch === p.branch &&
    !sending.has(r.thread) && !openQuestionForThread(now, r.thread) && !unsentAnswerForThread(now, r.thread) &&
    !unsentCorrectionForThread(now, r.thread) && (r.ended || !unheard(now, effectiveHeard(t, r)).length)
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

export function quotaWait(p: Project, q: Kept, t: KeptTask, why: string, retryAt?: number) {
  if (!current(p, q, t) || !t.run) return
  const old = t.providerRecovery
  if (retryAt && Number.isFinite(new Date(retryAt).getTime())) {
    const deadline = new Date(retryAt).toISOString()
    if (!why.includes(deadline)) why += ` Retry at ${deadline}.`
  }
  if (old?.thread === t.run.thread && old.phase === "waiting" && old.why === why && old.retryAt === retryAt)
    return wait(q, why, t.id)
  store(t, { attempts: old?.attempts ?? 0, phase: "waiting", why, retryAt, thread: t.run.thread, started: t.run.started })
  wait(q, why, t.id)
}

/** The task snapshot is the in-process compare-and-set. Only a confirmed claim
 * may touch the worker. A crash after preservation requires a fresh inspection. */
export async function recoverProvider(p: Project, q: Kept, t: KeptTask, why: string, reconcile = reconcileWriter) {
  const r = t.run, old = t.providerRecovery
  if (!r || active.has(t.id) || !current(p, q, t)) return
  const queued = t.state === "waiting"
  if (!queued && (t.state !== "running" || r.ended)) return
  if (old && old.thread !== r.thread) return
  if (old?.retryAt && old.retryAt > Date.now()) return void wait(q, old.why, t.id)
  const attempts = old?.attempts ?? 0
  const interrupted = old?.phase === "preserving" && old.started === r.started
  if (!queued && attempts >= 3) {
    const reason = why.startsWith("Automatic recovery stopped") ? why : `Automatic recovery stopped after three attempts. ${why}`
    if (old?.why !== reason) store(t, { attempts, phase: "blocked", why: reason, thread: r.thread, started: r.started })
    return void wait(q, reason, t.id)
  }
  active.add(t.id)
  try {
    const claim: Recovery = { attempts, phase: interrupted ? "preserving" : "checking", why,
      thread: r.thread, started: r.started, token: newId() }
    let task = store(t, claim)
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
      store(task, { ...claim, phase: "blocked", why: reason, retryAt: Date.now() + backoff(attempts) })
      wait(q, reason, t.id)
    }
    const checkWriter = async (mode: "inspect" | "recover") => {
      try { return await reconcile(p, fresh(q)!, task, mode) }
      catch { return { state: "blocked" as const, why: "Could not verify the original worker. Its work remains protected." } }
    }
    if (!await confirm() || !owns()) return
    // A queued replacement must pass inspection again, including after restart.
    // Never replay an interrupted preservation without checking the original.
    if (queued || interrupted || old?.phase === "checking" || old?.phase === "blocked") {
      let check = await checkWriter("inspect")
      if (!owns()) return
      // A returned builder may have local-only edits. Never launch from a
      // preservation result alone: verify the saved layers in a fresh inventory.
      if ((!queued || r.ended) && "needsPreservation" in check && check.needsPreservation) {
        task = store(task, { ...claim, phase: "preserving" })
        if (!await confirm() || !owns()) return
        const result = await checkWriter("recover")
        if (!owns()) return
        if (result.state !== "clear") return block(result.why)
        check = await checkWriter("inspect")
        if (!owns()) return
      }
      if (check.state !== "clear") return block(check.why)
      if (queued) {
        task = store(task, { ...claim, phase: "waiting", why: "" })
        if (await confirm() && owns()) return task
        return
      }
    }
    if (!interrupted && task.providerRecovery?.phase !== "preserving") {
      task = store(task, { ...claim, phase: "preserving" })
      if (!await confirm() || !owns()) return
      const result = await checkWriter("recover")
      if (!owns()) return
      if (result.state !== "clear") return block(result.why)
    }
    if (!owns()) return
    const retryAt = Date.now() + backoff(attempts + 1)
    const reason = `${why} Waiting to retry (attempt ${attempts + 1} of 3).`
    task = save("task", { ...task, state: "waiting", run: over(r), tries: Math.max(0, task.tries - 1),
      parked: { thread: r.thread, branch: r.branch, from: r.server, why, verifyTerminal: true }, retryRun: undefined,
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
