import { wordsTotal } from "../ask.ts"
import { takes } from "../servers.ts"
import { confirmWrite, get, save } from "../store.ts"
import { findWorkerStart, titles } from "../t3.ts"
import type { Project } from "../types.ts"
import { eligibleBuilder } from "./builder-dispatch.ts"
import { historicalCollision } from "./historical-collision.ts"
import { branchOf, fresh, taskBranch, type Kept, type KeptTask } from "./kept.ts"
import { lookupReceipt, originOf } from "./legacy-start.ts"
import { detachedRepair, repairStamp, unsentRepairEvidence } from "./unsent-repair.ts"
import { attemptKey, type WorkerStart } from "./worker-start.ts"
import { readableWorker } from "./worker-terminal.ts"

function unsent(p: Project, q: Kept, t: KeptTask, x: WorkerStart) {
  const s = get("server", x.server), project = get("project", p.id)
  return project && !project.archived && q.project === project.id && s?.on && s.load?.online &&
    readableWorker(s, project) && takes(project, s) && x.origin === originOf(s, project) &&
    x.phase === "lookup" && typeof x.token === "string" && !!x.token.trim() &&
    typeof x.model === "string" && !!x.model.trim() && x.lookupReceipt === lookupReceipt(x) &&
    x.key === attemptKey(q, t) && x.title === titles.party(q, t) && x.had === wordsTotal(q) &&
    x.base === "origin/" + branchOf(q) && x.branch === taskBranch(branchOf(q), q, t) &&
    (!q.behind?.length || q.anyway) && !q.resetBranch && !q.voiceHold && !q.voiceLaunch && eligibleBuilder(q, t) &&
    t.tries === 0 && !t.branchRetry && !t.run && !t.check && (t.parked === undefined || detachedRepair(t)) && !t.sleepCopy &&
    !t.together && !t.retryMerge && !t.moves && !t.checkStarts && !t.slow && !t.gotMain &&
    !t.retainedRental && !t.providerRecovery && !t.retryRun && !t.retryProof &&
    !t.commit && !t.base && !t.proved && !t.proofTarget && !t.mergeOk && !t.shots?.length &&
    !t.agentProve?.length && !t.notes?.length && !t.checked && !t.tried?.length &&
    !t.workerRepairs?.pickup && !t.workerRepairs?.scoutQueuedAt
}

async function evidence(p: Project, q: Kept, t: KeptTask, x: WorkerStart, target: string, current: () => boolean) {
  const server = get("server", x.server)
  if (!server || !current() || target === x.branch) return
  // historicalCollision binds unsentRepairEvidence into its digest. Keep
  // the local source and claims current throughout the remote inventory too.
  if (!t.parked) return historicalCollision(server, p, q, t, x, current).catch(() => undefined)
  const stamp = repairStamp(p, q, t, x)
  if (!stamp) return
  const valid = () => current() && repairStamp(p, q, t, x) === stamp
  const history = await historicalCollision(server, p, q, t, x, valid).catch(() => undefined)
  if (!history || !valid()) return
  // The inventory can be slow. Confirm the source again at its far end.
  const repair = await unsentRepairEvidence(p, q, t, x, valid)
  if (repair && valid()) return [stamp, repair, history].join(":")
}

export async function queueCollision(p: Project, q: Kept, t: KeptTask, x: WorkerStart, same: () => boolean) {
  const prior = t.workerRepairs
  if (t.collisionRetry || (prior && (prior.key !== x.key || !Number.isInteger(prior.count) ||
      prior.count < 0 || prior.count >= 3))) return false
  const current = () => same() && fresh(q) === q && get("task", t.id) === t && t.workerStart === x && !!unsent(p, q, t, x)
  if (!current()) return false
  const next = { ...t, branchRetry: 1, workerStart: undefined }
  const fingerprint = await evidence(p, q, t, x, taskBranch(branchOf(q), q, next), current)
  if (!fingerprint || !current()) return false
  const count = (prior?.count ?? 0) + 1
  save("task", { ...next, workerRepairs: { key: attemptKey(q, next), count },
    collisionRetry: { original: x, fingerprint, count, wish: q.wished ?? q.at, at: q.at } } as KeptTask)
  await confirmWrite("task", t.id)
  return true
}

// Reconstruct the original identity from the durable handoff, even after restart.
// Only our own new submit intent may coexist with this check.
export async function verifyCollision(p: Project, t: KeptTask, record: WorkerStart, guard: () => boolean) {
  const retry = t.collisionRetry!, x = retry.original, q = get("quest", t.quest) as Kept | undefined
  if (!q || !x || retry.at !== q.at || retry.wish !== (q.wished ?? q.at) || t.branchRetry !== 1 ||
      !Number.isInteger(retry.count) || retry.count < 1 || retry.count > 3 ||
      t.workerRepairs?.count !== retry.count || t.workerRepairs.key !== record.key ||
      record.token === x.token || record.title !== x.title || record.base !== x.base ||
      record.branch !== taskBranch(branchOf(q), q, t) || record.had !== x.had) return false
  const original = { ...t, branchRetry: undefined, collisionRetry: undefined, workerStart: x }
  const current = () => guard() && fresh(q) === q && !!unsent(p, q, original, x)
  const destination = get("server", record.server)
  if (!destination || !current()) return false
  if (record.phase === "submit" && await findWorkerStart(destination, p, record).catch(() => undefined) !== null)
    return false
  const latest = get("task", t.id) as KeptTask | undefined
  if (!latest || latest.collisionRetry !== retry || !current() ||
      (record.phase === "submit" ? latest.workerStart !== record : !!latest.workerStart)) return false
  const fingerprint = await evidence(p, q, latest, x, record.branch, current)
  return !!fingerprint && fingerprint === retry.fingerprint && current()
}
