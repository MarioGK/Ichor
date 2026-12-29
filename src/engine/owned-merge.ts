/** A completed repair can advance an original builder's branch, or prove its
 * commit again. A later, never-sent offer to that thread has no checkout of its own. */
import { createHash } from "node:crypto"
import { openQuestionForThread, unsentAnswerForThread } from "../ask.ts"
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { gitRead } from "../git.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { writerSnapshot } from "../park.ts"
import { run } from "../servers.ts"
import { get, taskForQuest } from "../store.ts"
import { endedWorker, pendingTurn, writerDetails } from "../t3.ts"
import { sending } from "../thread-sending.ts"
import type { Project, Server } from "../types.ts"
import { accountedTurns, clearedBuilder } from "../worker-terminal-probe.ts"
import { eligibleBuilder } from "./builder-dispatch.ts"
import { branchOf, fresh, taskBranch, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { originOf } from "./legacy-start.ts"
import { ownedSiblingMerge } from "./sibling-merge.ts"
import { repairSourceClaimed } from "./unsent-repair.ts"
import type { WorkerStart } from "./worker-start.ts"
import { readableWorker, terminalRevision } from "./worker-terminal.ts"

function source(p: Project, q: Kept, t: KeptTask, intent?: WorkerStart) {
  const project = get("project", p.id), a = t.parked, saved = a?.ownedMerge
  const s = a?.from && get("server", a.from)
  if (!project || project.archived || project.url !== p.url || project.branch !== p.branch || q.project !== p.id ||
      !s || s.rented || !s.load?.online || !readableWorker(s, p) || (s.agent && (!s.agent.connected || s.agent.revoked)) ||
      !q.commit || !a?.unsentRepair || !a.branch || !a.thread || a.snapshot || a.siblingMerge || a.verifyTerminal ||
      q.resetBranch || q.voiceHold || q.voiceLaunch || q.workerStart || (q.behind?.length && !q.anyway) ||
      (q.leader && !q.leader.ended) || (q.judge && !q.judge.ended) || !eligibleBuilder(q, t) ||
      taskForQuest(q.id, t.id) !== t || t.role !== "repair" || t.tries !== 0 || t.workerStart !== intent ||
      t.retryRun || t.retryMerge || t.retryProof || t.branchRetry || t.sleepCopy || t.retainedRental || t.check ||
      t.commit || t.base || t.proofTarget || t.proved || t.tried?.length || t.collisionRetry || t.failedRepair || t.repairEvidence ||
      q.lostTasks?.some(x => x.n === t.n) || q.agents?.some(x => x.n === t.n || x.state === "running") ||
      q.events?.some(e => e.n === t.n && ["begun", "again", "lost"].includes(e.what))) return
  if (saved ? (t.run || t.providerRecovery || t.together || (intent && (intent.phase !== "submit" || !intent.token ||
      intent.branch !== taskBranch(branchOf(q), q, t) || intent.base !== "origin/" + branchOf(q))))
    : (intent || !t.run?.ended || !t.together || t.workerRepairs?.count || t.providerRecovery?.saved)) return
  const tasks = tasksOf(q) as KeptTask[]
  const peers = tasks.filter(x => x !== t && x.run?.thread === a.thread)
  const [first, owner] = peers, agents = q.agents?.filter(x => x.thread === a.thread), agent = agents?.[0]
  const offered = saved?.offered ?? t.run?.ended
  if (new Set(tasks.map(x => x.n)).size !== tasks.length || peers.length !== 2 || !offered ||
      !first?.run?.ended || !owner?.run?.ended || first.role !== "builder" || owner.role !== "repair" ||
      first.n >= owner.n || owner.n >= t.n || first.run.ended > owner.run.started || owner.run.ended > offered ||
      first.run.model !== owner.run.model || !owner.run.seen || !Number.isSafeInteger(owner.run.seenCount) || owner.run.seenCount! < 1 ||
      agents?.length !== 1 || !agent || agent.state !== "done" || agent.role !== "builder" || agent.n !== first.n ||
      agent.started !== first.run.started || agent.ended !== first.run.ended || agent.model !== first.run.model ||
      agent.branch !== a.branch || agent.server !== s.id || !new RegExp("^ichor/q" + q.n + "-" + first.n + "-[a-z0-9]+$").test(a.branch) ||
      peers.some(x => x.run?.server !== s.id || x.run.branch !== a.branch) ||
      tasks.some(x => x !== t && (x.state !== "done" || x.workerStart || (x.run && !x.run.ended) || (x.check && !x.check.ended))) ||
      repairSourceClaimed(p, q, t, owner, first)) return
  const siblings = tasks.filter(x => x !== t && x.role === "repair" && x.base === q.commit && x.commit !== q.commit)
  const turns = [...peers, ...siblings]
  if (new Set(siblings.map(x => x.run?.thread)).size !== siblings.length ||
      new Set(siblings.map(x => x.run?.branch)).size !== siblings.length ||
      // A proof-only repair keeps the builder's commit. No sibling may repeat it.
      new Set(turns.map(x => x.commit)).size !== turns.length - Number(first.commit === owner.commit)) return
  for (const x of turns) {
    const r = x.run
    if (!r?.thread || !r.server || !r.branch || !r.model || !r.started || !r.ended || r.started > r.ended ||
        !x.commit || x.proved !== x.commit || !sameGitObjectFormat(q.commit, x.commit) ||
        x.retryRun || x.retryProof || x.retryMerge || x.parked || x.providerRecovery || x.proofTarget ||
        r.asked || r.toolAsking || r.toolAsked?.length || r.turn || sending.has(r.thread) ||
        openQuestionForThread(q, r.thread) || unsentAnswerForThread(q, r.thread) || unsentCorrectionForThread(q, r.thread) ||
        (siblings.includes(x) && (r.thread === a.thread || r.branch === a.branch ||
          !new RegExp("^ichor/q" + q.n + "-" + x.n + "-[a-z0-9]+$").test(r.branch)))) return
  }
  const stamp = createHash("sha256").update(JSON.stringify([originOf(s, p), q.id, q.n, q.at, q.starts, q.commit, t.id,
    t.n, t.title, t.brief, offered, turns.map(x => [x.id, x.n, x.role, x.base, x.commit, x.run!.thread, x.run!.branch,
      x.run!.server, x.run!.model, x.run!.started, x.run!.ended, x.run!.seenCount, x.run!.seen])])).digest("hex")
  const offer = { ...t, run: { ...owner.run, ended: offered } }
  return { s, offer, first, owner, siblings, offered, stamp }
}

const seal = (stamp: string, tip: string) => createHash("sha256").update(stamp + ":" + tip).digest("hex")

export function ownedMergeReady(p: Project, q: Kept, t: KeptTask) {
  const saved = t.parked?.ownedMerge
  if (!saved) return false
  const check = source(p, q, t)
  return !!check && saved.stamp === seal(check.stamp, saved.tip)
}

/** A clean checkout, or a settled thread whose checkout cleanup removed while
 * the exact local branch stayed. Anything else is unsaved or unknown work. */
async function checkout(s: Server, p: Project, offer: KeptTask, commit: string, count: number) {
  const r = offer.run!
  const revision = await terminalRevision(p, offer, true)
  const row = (await writerDetails(s, r.thread))?.thread
  if (!row?.worktreePath || row.branch !== r.branch || row.status !== "completed" || row.activeRunId !== null ||
      row.runCount !== count || !endedWorker(row) || pendingTurn(row)) return
  if (revision) {
    const files = await writerSnapshot(s, p.id, p.url, r.branch!, row.worktreePath, "", true)
    return files?.changed === false && files.saved === commit
      ? async () => await terminalRevision(p, offer, true) === revision : undefined
  }
  if (!row.settled) return
  const env = { ID: p.id, THREAD: r.thread, BRANCH: r.branch!, WORK: row.worktreePath, COMMIT: commit }
  const cleared = async () => {
    const check = await run(s, clearedBuilder, env, "", 30_000).catch(() => undefined)
    return check?.ok && !check.lost ? /^@cleared [a-f0-9]{16}$/.exec(check.out.trim())?.[0] : undefined
  }
  const receipt = await cleared()
  return receipt ? async () => await cleared() === receipt : undefined
}

/** The repair saw every earlier turn of its thread. More than one of them
 * needs the worker's own history to place each inside the builder's run. */
async function accounted(s: Server, p: Project, first: KeptTask, owner: KeptTask) {
  const a = first.run!, r = owner.run!
  if (r.seenCount === 1) return "single"
  const check = await run(s, accountedTurns, { ID: p.id, THREAD: r.thread, BRANCH: r.branch!, BUILDER_TURNS: String(r.seenCount),
    START: String(a.started), END: String(a.ended), REPAIR: String(r.started), REPAIRED: String(r.ended) }, "", 30_000).catch(() => undefined)
  return check?.ok && !check.lost ? /^@turns [a-f0-9]{16}$/.exec(check.out.trim())?.[0] : undefined
}

/** Run twice, before detaching and after a confirmed intent. The second
 * verification returns a synchronous guard for the actual transport. */
export async function proveOwnedMerge(p: Project, q: Kept, t: KeptTask, intent?: WorkerStart) {
  const saved = t.parked?.ownedMerge, initial = source(p, q, t, intent)
  if (!initial || fresh(q) !== q) return
  const { s, offer, first, owner, siblings, offered, stamp } = initial
  if (saved && (!intent || saved.stamp !== seal(stamp, saved.tip))) return
  const current = () => {
    const now = fresh(q)
    return !!now && source(p, now, t, intent)?.stamp === stamp
  }
  const turns = await accounted(s, p, first, owner)
  if (!turns || !current()) return
  const unchanged = await checkout(s, p, offer, owner.commit!, owner.run!.seenCount! + 1)
  if (!unchanged || !current()) return
  let tip = saved?.tip
  if (!tip) {
    const result = await gitRead(p, 'git ls-remote --refs origin "refs/heads/$B"', { B: branchOf(q) })
    const [oid, ref, extra] = result.out.trim().split(/\s+/)
    if (!result.ready || !result.ok || !current() || extra || !oid || ref !== "refs/heads/" + branchOf(q)) return
    tip = oid
  }
  const recheck = async () => current() && await accounted(s, p, first, owner) === turns && await unchanged() && current()
  if (!await ownedSiblingMerge(p, q, offer, siblings, tip, owner.commit!, first.commit!, recheck) || !current()) return
  return { receipt: { stamp: seal(stamp, tip), tip, offered }, current }
}
