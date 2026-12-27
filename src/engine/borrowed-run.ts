/** addRepairTask borrows a completed thread to offer its author a follow-up.
 * When sendBack never sent that offer the old run is not a repair attempt. */
import { openQuestionForThread, unsentAnswerForThread } from "../ask.ts"
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { gitRead } from "../git.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { parkedRef, writerSnapshot } from "../park.ts"
import { run } from "../servers.ts"
import { clearedBuilder } from "../worker-terminal-probe.ts"
import { confirmWrite, get, save, taskForQuest } from "../store.ts"
import { answer, writerDetails } from "../t3.ts"
import { sending } from "../thread-sending.ts"
import type { Project } from "../types.ts"
import { eligibleBuilder } from "./builder-dispatch.ts"
import { branchOf, fresh, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { originOf } from "./legacy-start.ts"
import { taskWaits, updateQuestWait } from "./waits.ts"
import { readableWorker, terminalRevision } from "./worker-terminal.ts"

function borrowedFrom(q: Kept, t: KeptTask) {
  const r = t.run, parked = t.parked, recovery = t.providerRecovery
  if (!r?.ended || !r.thread || !r.branch || !q.commit || t.role !== "repair" || !t.together || t.tries !== 0 ||
      t.retryRun || t.retryMerge || t.retryProof || t.workerStart || t.commit || t.proofTarget || t.sleepCopy ||
      r.toolAsking || r.asked || r.turn || t.tried?.length || !eligibleBuilder(q, t)) return
  if (parked?.thread !== r.thread || parked.branch !== r.branch || parked.from !== r.server ||
      parked.snapshot || parked.verifyTerminal) return
  if (recovery && (recovery.attempts !== 0 || recovery.stop || recovery.runId || recovery.providerWhy ||
      !["checking", "blocked"].includes(recovery.phase) || recovery.thread !== r.thread ||
      recovery.started !== r.started || recovery.server !== r.server || recovery.branch !== r.branch)) return
  if (sending.has(r.thread) || openQuestionForThread(q, r.thread) || unsentAnswerForThread(q, r.thread) ||
      unsentCorrectionForThread(q, r.thread) || q.lostTasks?.some(x => x.n === t.n) ||
      q.agents?.some(a => a.n === t.n) || q.events?.some(e => e.n === t.n &&
        (e.what === "begun" || e.what === "again" || e.what === "lost" || (e.what === "step" && e.step === "start")))) return
  const peers = (tasksOf(q) as KeptTask[]).filter(x => x.id !== t.id && x.run?.thread === r.thread)
  if (peers.some(x => x.state !== "done" || !x.run?.ended || x.run.server !== r.server || x.run.branch !== r.branch ||
      x.run.started > r.started)) return
  const owners = peers.filter(x => x.run?.started === r.started)
  const owner = owners[0]
  if (owners.length !== 1 || !owner?.commit || !owner.run?.ended || owner.n >= t.n || owner.run.ended > r.ended ||
      owner.run.model !== r.model || owner.run.seenCount !== r.seenCount || owner.run.seen !== r.seen ||
      !sameGitObjectFormat(owner.commit, q.commit)) return
  // The task that first created the thread may itself have handed it down.
  const agent = q.agents?.find(a => a.thread === r.thread)
  if (!agent?.n || agent.state !== "done" || agent.server !== r.server ||
      agent.branch !== r.branch || !peers.some(x => x.n === agent.n) ||
      !new RegExp(`^ichor/q${q.n}-${agent.n}-[a-z0-9]+$`).test(r.branch)) return
  // Agent history has one entry per thread. A second task can reuse the
  // original builder for proof only, leaving that first end time unchanged.
  if (agent.ended !== owner.run.ended) {
    const first = peers.find(x => x.n === agent.n)
    if (!parked.unsentRepair || peers.length !== 2 || !first?.run?.ended || first.n >= owner.n ||
        first.run.started !== agent.started || first.run.ended !== agent.ended || first.run.ended > owner.run.started ||
        first.commit !== owner.commit || first.proved !== first.commit || owner.proved !== owner.commit ||
        owner.role !== "repair" || r.seenCount !== 1 || !r.seen || !get("server", r.server)) return
  }
  // Only these paths in sendBack precede tellRun. An exception during a
  // submission can also leave tries at zero, so absence of a receipt is insufficient.
  const said = parked.said && answer<{ done?: boolean; result?: string }>(parked.said)
  if (!parked.unsentRepair && parked.why !== `${r.server} did not answer.` &&
      !(said && said.done === true && owner.result && said.result === owner.result)) return
  return owner
}

// mergeAndFinish can fast-forward the quest branch while a sibling waits.
// q.commit remains the revision that failed the shared check.
function completedSibling(q: Kept, t: KeptTask) {
  const siblings = (tasksOf(q) as KeptTask[]).filter(other =>
    other.id !== t.id && other.role === "repair" && other.state === "done" && other.base === q.commit &&
    other.run?.ended && other.run.thread !== t.run?.thread && other.run.branch !== t.run?.branch &&
    other.commit !== q.commit && other.proved === other.commit && sameGitObjectFormat(other.commit, q.commit))
  return siblings.length === 1 ? siblings[0] : undefined
}

export async function detachBorrowedRun(p: Project, q: Kept, t: KeptTask) {
  const owner = borrowedFrom(q, t)
  if (!owner) return false
  const r = t.run!, s = get("server", r.server)
  const current = () => {
    const now = fresh(q), project = get("project", p.id)
    return now?.project === p.id && now.starts === q.starts && now.commit === q.commit && project && !project.archived &&
      project.url === p.url && project.branch === p.branch && taskForQuest(q.id, t.id) === t && borrowedFrom(now, t) === owner
  }
  if (!current()) return true
  // The former task retains its own receipt. If its checkout still exists,
  // verify that it is terminal and fully pushed before relinquishing it.
  const revision = s && await terminalRevision(p, t, true)
  let recheck: (() => Promise<boolean>) | undefined
  if (s) {
    if (!revision && (!t.parked?.unsentRepair || !s.load?.online || !readableWorker(s, p))) return false
    const thread = (await writerDetails(s, r.thread).catch(() => undefined))?.thread
    if (thread?.status !== "completed" || thread.activeRunId || thread.branch !== r.branch || !thread.worktreePath) return false
    if (r.seenCount !== undefined && thread.runCount !== r.seenCount + 1) return false
    if (revision) {
      const files = await writerSnapshot(s, p.id, p.url, r.branch!, thread.worktreePath, "", true).catch(() => undefined)
      if (files?.changed !== false || files.saved !== owner.commit) return false
      recheck = async () => revision === await terminalRevision(p, t, true)
    } else {
      if (!thread.settled) return false
      const env = { ID: p.id, THREAD: r.thread, BRANCH: r.branch!, WORK: thread.worktreePath, COMMIT: owner.commit! }
      const cleared = async () => {
        const check = await run(s, clearedBuilder, env, "", 30_000).catch(() => undefined)
        if (check?.ok && !check.lost && /^@cleared [a-f0-9]{16}$/.test(check.out.trim())) return check.out.trim()
      }
      const receipt = await cleared()
      if (!receipt) return false
      recheck = async () => receipt === await cleared()
    }
  } else if (!/^a37-[a-f0-9]{6}$/.test(r.server) || (!t.parked?.unsentRepair && t.parked?.why !== `${r.server} did not answer.`)) return false
  const B = branchOf(q), sibling = completedSibling(q, t)
  const checked = await gitRead(p, `[ "$(git remote get-url origin)" = "$URL" ]
git merge-base --is-ancestor "$SOURCE" "$QUEST"
if [ -n "$ADVANCE" ]; then git merge-base --is-ancestor "$QUEST" "$ADVANCE"; fi
git ls-remote --refs origin "refs/heads/$B" "refs/heads/$OLD" "refs/heads/$B-$N-*" "$PARKED"`,
    { URL: p.url, SOURCE: owner.commit!, QUEST: q.commit!, ADVANCE: sibling?.commit ?? "", B, OLD: r.branch!, N: String(t.n), PARKED: parkedRef(r) },
    { need: [owner.commit!, q.commit!, sibling?.commit ?? ""] })
  const refs = checked.out.trim().split("\n")
  const advanced = !refs.includes(`${q.commit}\trefs/heads/${B}`)
  if (!checked.ready || !checked.ok || refs.length !== 2 || !refs.includes(`${owner.commit}\trefs/heads/${r.branch}`) ||
      (advanced && (!sibling || !refs.includes(`${sibling.commit}\trefs/heads/${B}`)))) return false
  if (recheck && !await recheck()) return false
  const latest = get("server", r.server)
  if (!current() || (advanced && completedSibling(q, t) !== sibling) ||
      (latest && originOf(latest, p)) !== (s && originOf(s, p))) return true
  // Preserve the parked reference for ordinary pickup if the remote advances.
  // Next tick recomputes the attempt key and starts on the repair's own branch.
  save("task", { ...t, run: undefined, together: undefined, providerRecovery: undefined } as KeptTask)
  await confirmWrite("task", t.id)
  taskWaits.delete(t.id)
  updateQuestWait(p, q)
  return true
}
