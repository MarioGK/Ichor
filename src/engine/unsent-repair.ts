import { createHash } from "node:crypto"
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { openQuestionForThread, unsentAnswerForThread, wordsTotal } from "../ask.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { ORIGIN, parkedRef } from "../park.ts"
import { run, takes } from "../servers.ts"
import { all, get } from "../store.ts"
import { answer, endedWorker, pendingTurn, titles, writerDetails } from "../t3.ts"
import { collectStoreThreads } from "../threads.ts"
import type { Project } from "../types.ts"
import { branchOf, fresh, taskBranch, type Kept, type KeptTask } from "./kept.ts"
import { lookupReceipt, originOf } from "./legacy-start.ts"
import { pickupAllowed } from "./parked-pickup.ts"
import { attemptKey, type WorkerStart } from "./worker-start.ts"
import { readableWorker, terminalRevision } from "./worker-terminal.ts"

// A store round trip may reorder object keys.
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_, v) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)).digest("hex")
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim()

// This is the persisted output of detachBorrowedRun, never a snapshot,
// sleeping copy, sibling merge or a repair which already had a turn.
export function detachedRepair(t: KeptTask) {
  const a = t.parked
  return t.role === "repair" && t.tries === 0 && a?.unsentRepair === true && text(a.thread) &&
    text(a.branch) && text(a.from) && text(a.said) &&
    Object.keys(a).every(k => ["thread", "branch", "from", "said", "unsentRepair"].includes(k)) &&
    !t.run && !t.together && !t.providerRecovery && !t.sleepCopy && !t.retainedRental &&
    !t.retryRun && !t.retryMerge && !t.retryProof && !t.moves && !t.slow && !t.gotMain &&
    !t.check && !t.checked && !t.checkStarts && !t.checkTries && !t.merge && !t.mergeOk && !t.mergeTries &&
    !t.commit && !t.proved && !t.base && !t.proofTarget && !t.proofs?.length && !t.agentProve?.length &&
    !t.notes?.length && !t.shots?.length && !t.tried?.length && !t.result && !t.summary
}

export function repairSourceClaimed(p: Project, q: Kept, t: KeptTask, owner: KeptTask, first?: KeptTask) {
  const { thread, branch } = t.parked!
  const quests = all("quest") as Kept[], tasks = all("task") as KeptTask[]
  // Omit the candidate and exact completed source turns. For an unsent
  // borrowed offer the run and zero-attempt claim are copies of the owner.
  const index = collectStoreThreads({ projects: all("project"), routines: all("routine"),
    quests: quests.map(a => a !== q ? a : { ...a, threads: a.threads?.filter(id => id !== thread),
      agents: a.agents?.filter(r => r.thread !== thread) }),
    tasks: tasks.map(a => a === t ? { ...a, parked: undefined, ...(first && { run: undefined, providerRecovery: undefined }) }
      : a === owner || a === first ? { ...a, run: undefined } : a) })
  const projects = new Map(quests.map(a => [a.id, a.project]))
  return index.knownIds.has(thread) || index.blocked.has(thread) ||
    index.activeBranchesByProject.get(p.id)?.has(branch!) || index.unknownActiveBranchProjects.has(p.id) ||
    quests.some(a => openQuestionForThread(a, thread) || unsentAnswerForThread(a, thread) ||
      unsentCorrectionForThread(a, thread) || a.voiceLaunch?.run.thread === thread ||
      (a.project === p.id && a.agents?.some(r => r.branch === branch && r.thread !== thread))) ||
    tasks.some(a => a !== t && a !== owner && a !== first && [a.run, a.check, a.parked, a.providerRecovery, a.sleepCopy].some(r =>
      r?.thread === thread || (r?.branch === branch && (!projects.has(a.quest) || projects.get(a.quest) === p.id))))
}

// Reconstruct the lookup identity without substituting a synthetic task in
// the store. Only the confirmed replacement may coexist with the receipt.
function source(p: Project, q: Kept, t: KeptTask, x: WorkerStart) {
  const a = t.parked, retry = t.collisionRetry, repairs = t.workerRepairs
  const original = { ...t, branchRetry: undefined }, B = branchOf(q)
  const project = get("project", p.id), host = get("server", x.server)
  const at = parseInt(x.token.slice(0, 12), 16)
  if (!a || !detachedRepair(t) || !Number.isSafeInteger(q.at) || !Number.isSafeInteger(q.wished ?? q.at) ||
      fresh(q) !== q || get("task", t.id) !== t || q.project !== p.id ||
      !project || project.archived || project.url !== p.url || project.branch !== p.branch ||
      !host?.load?.online || !readableWorker(host, project) || !takes(project, host) ||
      !pickupAllowed(q, t) || q.resetBranch || q.voiceHold || q.voiceLaunch || q.workerStart ||
      (q.leader && !q.leader.ended) || (q.judge && !q.judge.ended) ||
      x.phase !== "lookup" || !/^[a-f0-9]{24}$/.test(x.token) || at < q.at || at < (q.wished ?? q.at) ||
      at > Date.now() || !text(x.model) || x.origin !== originOf(host, project) || x.lookupReceipt !== lookupReceipt(x) ||
      x.key !== attemptKey(q, original) || x.title !== titles.party(q, t) || x.base !== "origin/" + B ||
      x.branch !== taskBranch(B, q, original) || x.had !== wordsTotal(q) || t.wordsAt !== x.had ||
      (repairs && (repairs.key !== attemptKey(q, t) || !Number.isSafeInteger(repairs.count) ||
        repairs.count < 0 || repairs.count > (retry ? 3 : 2) || repairs.pickup || repairs.scoutQueuedAt))) return
  const pending = t.workerStart
  if (retry) {
    const destination = pending && get("server", pending.server)
    if (retry.original !== x || retry.at !== q.at || retry.wish !== (q.wished ?? q.at) ||
        t.branchRetry !== 1 || !repairs || repairs.count < 1 || retry.count !== repairs.count ||
        !text(retry.fingerprint) || (pending && (!destination || pending.origin !== originOf(destination, project) ||
          pending.phase !== "submit" || pending.key !== repairs.key || !text(pending.model) || pending.lookupReceipt !== undefined ||
          pending.title !== x.title || pending.had !== x.had || pending.base !== x.base ||
          pending.branch !== taskBranch(B, q, t) || pending.token === x.token || !/^[a-f0-9]{24}$/.test(pending.token)))) return
  } else if (pending !== x || t.branchRetry) return

  const siblings = (all("task") as KeptTask[]).filter(other => other.quest === q.id && other !== t)
  const owners = siblings.filter(other => other.run?.thread === a.thread)
  const owner = owners[0], r = owner?.run, s = a.from && get("server", a.from)
  const agents = q.agents?.filter(agent => agent.thread === a.thread), agent = agents?.[0]
  const hint = answer<{ done?: boolean; result?: string }>(a.said!)
  if (!s || s.rented || !s.load?.online || !readableWorker(s, p) || (s.agent && (!s.agent.connected || s.agent.revoked)) ||
      !r?.ended || !owner || owners.length !== 1 ||
      owner.role !== "builder" || owner.n >= t.n || owner.parked || owner.providerRecovery || owner.sleepCopy ||
      owner.retryRun || owner.retryMerge || owner.retryProof || !owner.commit || owner.proved !== owner.commit ||
      !q.commit || !sameGitObjectFormat(owner.commit, q.commit) || !text(owner.result) ||
      hint?.done !== true || hint.result !== owner.result || !text(r.model) || r.server !== s.id || r.branch !== a.branch ||
      !new RegExp("^ichor/q" + q.n + "-" + owner.n + "-[a-z0-9]+$").test(a.branch!) ||
      !Number.isSafeInteger(r.started) || !Number.isSafeInteger(r.ended) || r.started < q.at || r.started > r.ended ||
      r.ended > at || r.asked || r.turn || r.toolAsking || r.toolAsked?.length || r.seen || r.seenCount ||
      agents?.length !== 1 || !agent || agent.n !== owner.n || agent.role !== "builder" || agent.state !== "done" ||
      agent.server !== s.id || agent.branch !== r.branch || agent.started !== r.started || agent.ended !== r.ended ||
      agent.model !== r.model || q.threads?.filter(id => id === a.thread).length !== 1 ||
      siblings.some(other => other.n === t.n || other.state !== "done" || other.workerStart ||
        (other.run && !other.run.ended) || (other.check && !other.check.ended)) ||
      q.agents?.some(other => other.n === t.n || other.state === "running") || q.lostTasks?.some(l => l.n === t.n) ||
      q.events?.some(e => e.n === t.n && ["begun", "again", "lost"].includes(e.what)) || repairSourceClaimed(p, q, t, owner)) return

  // Queue writes change the attempt key, count and wait explanation only.
  const { workerStart, workerRepairs, collisionRetry, branchRetry, modelWhy, ...inputs } = t
  const stamp = digest([originOf(s, p), q.id, q.at, q.wished, q.commit, q.words, q.proofs, inputs, owner, agent, x,
    (repairs?.count ?? 0) + (retry ? 0 : 1)])
  // Parked fingerprints store the local stamp, source evidence and history
  // in that order. Ordinary collisions retain their single history digest.
  if (retry && (!/^[a-f0-9]{64}(:[a-f0-9]{64}){2}$/.test(retry.fingerprint) ||
      !retry.fingerprint.startsWith(stamp + ":"))) return
  return { s, owner, stamp }
}

// Synchronous snapshot for the transport guard after the last awaited probe.
export function repairStamp(p: Project, q: Kept, t: KeptTask, x: WorkerStart) {
  try { return source(p, q, t, x)?.stamp } catch { return undefined }
}

export function currentRepair(p: Project, q: Kept, t: KeptTask) {
  const retry = t.collisionRetry
  return !!retry && !!repairStamp(p, q, t, retry.original)
}

// Use the source checkout directly. gitRead may fetch on a missing object.
// Compare one authoritative advertisement including every repair suffix.
const verify = `set -eo pipefail
export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
cd "$WORK"
${ORIGIN}
origin_ok
[ "$(pwd -P)" = "$WORK" ]
[ "$(git rev-parse --show-toplevel)" = "$WORK" ]
common=$(git rev-parse --path-format=absolute --git-common-dir)
[ "$common" = "$HOME/ichor/projects/$ID/.git" ]
[ ! -e "$common/info/grafts" ]
[ "$(git rev-parse --is-shallow-repository)" = false ]
[ "$(git symbolic-ref HEAD)" = "refs/heads/$OLD" ]
[ "$(git rev-parse HEAD)" = "$SOURCE" ]
[ "$(git cat-file -t "$QUEST")" = commit ]
git merge-base --is-ancestor "$SOURCE" "$QUEST"
flags=$(git ls-files -v)
if grep -Eq '^[Sa-z] ' <<< "$flags"; then exit 1; fi
status=$(git -c core.fsmonitor=false status --porcelain --untracked-files=all)
[ -z "$status" ]
refs=$(git ls-remote --refs origin "refs/heads/$B" "refs/heads/$OLD" "refs/heads/$B-$N-*" "$PARKED" | LC_ALL=C sort)
want=$(printf '%s\\t%s\\n' "$QUEST" "refs/heads/$B" "$SOURCE" "refs/heads/$OLD" | LC_ALL=C sort)
[ "$refs" = "$want" ]
echo @contained`

export async function unsentRepairEvidence(p: Project, q: Kept, t: KeptTask, x: WorkerStart,
  current: () => boolean): Promise<string | undefined> {
  try {
    if (!current()) return
    const initial = source(p, q, t, x)
    if (!initial) return
    const { s, owner, stamp } = initial, a = t.parked!
    const valid = () => current() && source(p, q, t, x)?.stamp === stamp
    const d = await writerDetails(s, a.thread), row = d?.thread, message = d?.messages?.[0]
    if (!valid() || !row?.worktreePath || row.status !== "completed" || row.activeRunId !== null ||
        row.pendingRequestCount !== 0 || row.runCount !== 1 || row.branch !== a.branch || !endedWorker(row) ||
        pendingTurn(row) || !row.latestRunId || d?.messages?.length !== 1 || message?.role !== "assistant" ||
        message.runId !== row.latestRunId || message.text !== a.said) return
    const revision = await terminalRevision(p, { ...owner, parked: a }, true)
    if (!revision || !valid()) return
    const result = await run(s, verify, { ID: p.id, URL: p.url, RELAY: "", WORK: row.worktreePath,
      B: branchOf(q), OLD: a.branch!, SOURCE: owner.commit!, QUEST: q.commit!, N: String(t.n), PARKED: parkedRef(a) }, "", 30_000)
    if (!valid() || !result.ok || result.lost || result.out.trim() !== "@contained") return
    const evidence = digest([stamp, revision, row.projectId, row.latestRunId, row.worktreePath, row.updatedAt])
    if (!t.collisionRetry || t.collisionRetry.fingerprint.split(":")[1] === evidence) return evidence
  } catch { return undefined }
}
