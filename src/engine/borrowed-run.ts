/** addRepairTask borrows a completed thread to offer its author a follow-up.
 * When sendBack never sent that offer the old run is not a repair attempt. */
import { createHash } from "node:crypto"
import { openQuestionForThread, unsentAnswerForThread } from "../ask.ts"
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { gitRead } from "../git.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { parkedRef, writerSnapshot } from "../park.ts"
import { run } from "../servers.ts"
import { sleepingCopy } from "../worker-backup.ts"
import { clearedBuilder } from "../worker-terminal-probe.ts"
import { all, confirmWrite, get, save, taskForQuest } from "../store.ts"
import { answer, writerDetails } from "../t3.ts"
import { sending } from "../thread-sending.ts"
import type { Project } from "../types.ts"
import { eligibleBuilder } from "./builder-dispatch.ts"
import { branchOf, fresh, hash, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { originOf } from "./legacy-start.ts"
import { verifyRetiredSibling } from "./retired-sibling.ts"
import { proveOwnedMerge } from "./owned-merge.ts"
import { exactSiblingMerge } from "./sibling-merge.ts"
import type { WorkerStart } from "./worker-start.ts"
import { removedRentalHistory } from "./removed-rental-repair.ts"
import { taskWaits, updateQuestWait } from "./waits.ts"
import { readableWorker, terminalRevision } from "./worker-terminal.ts"

function borrowedFrom(q: Kept, t: KeptTask, dispatch = false, retired = false, owned = false) {
  const r = t.run, parked = t.parked, recovery = t.providerRecovery
  if (!r?.ended || !r.thread || !r.branch || !q.commit || t.role !== "repair" || !t.together || t.tries !== 0 ||
      t.retryRun || t.retryMerge || t.retryProof || t.workerStart || t.commit || t.proofTarget || (t.sleepCopy && !parked?.unsentRepair) ||
      r.toolAsking || r.asked || r.turn || t.tried?.length || !eligibleBuilder(q, t)) return
  if (parked?.thread !== r.thread || parked.branch !== r.branch || parked.from !== r.server ||
      parked.snapshot || parked.verifyTerminal) return
  if (recovery && (recovery.attempts !== 0 || recovery.stop || recovery.runId || recovery.providerWhy ||
      !["checking", "blocked"].includes(recovery.phase) || recovery.thread !== r.thread ||
      recovery.started !== r.started || recovery.server !== r.server || recovery.branch !== r.branch)) return
  if (sending.has(r.thread) || openQuestionForThread(q, r.thread) || unsentAnswerForThread(q, r.thread) ||
      unsentCorrectionForThread(q, r.thread) || q.lostTasks?.some(x => x.n === t.n) ||
      q.agents?.some(a => a.n === t.n) || q.events?.some(e => e.n === t.n &&
        (e.what === "begun" || e.what === "again" || e.what === "lost" || (!dispatch && e.what === "step" && e.step === "start")))) return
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
  if (retired && (peers.length !== (agent.ended === owner.run.ended ? 1 : 2) ||
      peers.some(x => !x.run!.started || x.run!.started < t.sleepCopy!.made || x.run!.started > x.run!.ended! ||
        x.run!.asked || x.run!.toolAsking || x.run!.toolAsked?.length || x.run!.turn || x.providerRecovery ||
        x.retryRun || x.retryMerge || x.retryProof || x.proofTarget || x.parked))) return
  let history
  if (agent.ended !== owner.run.ended && peers.length > 2) {
    history = removedRentalHistory(q, t, owner, peers)
    if (!history) return
  } else if (agent.ended !== owner.run.ended) {
    const first = peers.find(x => x.n === agent.n)
    if (!parked.unsentRepair || peers.length !== 2 || !first?.run?.ended || first.n >= owner.n ||
        first.run.started !== agent.started || first.run.ended !== agent.ended || first.run.ended > owner.run.started ||
        (!owned && first.commit !== owner.commit) || first.proved !== first.commit || owner.proved !== owner.commit ||
        owner.role !== "repair" || (owned ? !Number.isSafeInteger(r.seenCount) || r.seenCount! < 1 : r.seenCount !== 1) || !r.seen || (!retired && !get("server", r.server))) return
  }
  // Only these paths in sendBack precede tellRun. An exception during a
  // submission can also leave tries at zero, so absence of a receipt is insufficient.
  const said = parked.said && answer<{ done?: boolean; result?: string }>(parked.said)
  if (!parked.unsentRepair && parked.why !== `${r.server} did not answer.` &&
      !(said && said.done === true && owner.result && said.result === owner.result)) return
  return { owner, history }
}

// mergeAndFinish can fast-forward the quest branch while a sibling waits.
// q.commit remains the revision that failed the shared check.
function completedSiblings(q: Kept, t: KeptTask) {
  return (tasksOf(q) as KeptTask[]).filter(other =>
    other.id !== t.id && other.role === "repair" && other.state === "done" && other.base === q.commit &&
    other.run?.ended && other.run.thread !== t.run?.thread && other.run.branch !== t.run?.branch &&
    other.commit !== q.commit && other.proved === other.commit && sameGitObjectFormat(other.commit, q.commit))
}

// Bind the small restart receipt to the actual turns, checkout and failed
// comparison. Rebuild it from current records on both sides of the Git read.
function mergeStamp(p: Project, q: Kept, t: KeptTask, owner: KeptTask, siblings: KeptTask[], tip: string, retiredOrigin?: string) {
  const r = t.run!, s = get("server", r.server), copy = t.sleepCopy
  const agents = q.agents?.filter(a => a.thread === r.thread), agent = agents?.[0]
  const origin = retiredOrigin ?? (s?.rented?.instance && !s.on && !s.agent?.connected &&
    sleepingCopy(p, t) === owner.commit ? originOf(s, p) : undefined)
  if (!origin || (retiredOrigin && s) || t.parked?.unsentRepair !== true || !copy || !copy.made || !copy.asleep ||
      copy.server !== r.server || copy.branch !== r.branch || copy.thread !== r.thread || copy.commit !== owner.commit ||
      copy.made > r.started || copy.asleep < r.ended! ||
      owner.proved !== owner.commit || (owner.role !== "builder" && owner.role !== "repair") ||
      agents?.length !== 1 || agent?.role !== "builder" || !agent.ended || agent.started > r.started ||
      r.toolAsked?.length || t.proved || t.branchRetry || t.check || (q.behind?.length && !q.anyway) ||
      q.workerStart || (q.leader && !q.leader.ended) || (q.judge && !q.judge.ended)) return
  const tasks = tasksOf(q) as KeptTask[]
  if (tasks.some(x => x.id !== t.id && (x.workerStart || x.state === "running" || (x.run && !x.run.ended) ||
      (x.check && !x.check.ended))) || q.agents?.some(a => a.state === "running")) return
  const first = tasks.find(x => x.n === agent.n)
  if (!first?.run || first.role !== "builder" || first.run.thread !== r.thread || first.run.started !== agent.started ||
      first.run.server !== r.server || first.run.branch !== r.branch || first.run.model !== agent.model) return
  const receipts = [owner, ...siblings]
  const threads = new Set<string>(), branches = new Set<string>(), commits = new Set<string>()
  for (const x of receipts) {
    const run = x.run!
    if (!run.thread || !run.server || !run.model || !run.branch || !run.started || !run.ended || run.started > run.ended ||
        !new RegExp(`^ichor/q${q.n}-[0-9]+-[a-z0-9]+$`).test(run.branch) ||
        run.asked || run.toolAsking || run.turn || run.toolAsked?.length || x.providerRecovery || x.retryRun || x.retryMerge ||
        x.retryProof || x.proofTarget || x.parked || sending.has(run.thread) || openQuestionForThread(q, run.thread) ||
        unsentAnswerForThread(q, run.thread) || unsentCorrectionForThread(q, run.thread) ||
        threads.has(run.thread) || branches.has(run.branch) || commits.has(x.commit!)) return
    threads.add(run.thread)
    branches.add(run.branch)
    commits.add(x.commit!)
  }
  if (tasks.some(x => x.id !== t.id && !receipts.includes(x) && x.run &&
      ((x.run.branch && branches.has(x.run.branch) && !threads.has(x.run.thread)) ||
        (threads.has(x.run.thread) && (x.state !== "done" || !x.run.ended))))) return
  const turns = receipts.map(x => [x.id, x.n, x.role, x.commit, x.base, x.run!.thread, x.run!.server, x.run!.branch,
    x.run!.started, x.run!.ended, x.run!.model, x.run!.seenCount, x.run!.seen])
  return createHash("sha256").update(JSON.stringify([origin, q.id, q.n, q.starts, q.commit, tip,
    t.id, t.n, r.ended, copy.asleep, agent.n, agent.started, agent.ended, agent.model, turns])).digest("hex")
}

// Reconstruct only from the queued snapshot. The persisted task owns the
// launch intent and must never be passed off as an unsent offer.
function siblingOffer(p: Project, q: Kept, t: KeptTask, retiredOrigin?: string) {
  const saved = t.parked?.siblingMerge
  if (!saved?.stamp || !saved.copy || t.workerStart || t.run || t.providerRecovery || t.sleepCopy || t.together) return
  const owner = taskForQuest(q.id, saved.owner) as KeptTask | undefined
  if (!owner?.run) return
  const offer = { ...t, together: true, sleepCopy: saved.copy, run: { ...owner.run, ended: saved.offered } }
  if (borrowedFrom(q, offer, true, !!retiredOrigin)?.owner !== owner) return
  const siblings = completedSiblings(q, offer)
  if (siblings.length >= 2 && mergeStamp(p, q, offer, owner, siblings, saved.tip, retiredOrigin) === saved.stamp)
    return { offer, owner, siblings }
}

export function precheckSiblingStart(p: Project, q: Kept, t: KeptTask): string | undefined {
  const invalid = "Check the sleep copy, unsent offer, terminal owner and proved sibling turns."
  const saved = t.parked?.siblingMerge
  if (!saved?.stamp || !saved.copy) return invalid
  if (get("server", saved.copy.server)) return siblingOffer(p, q, t) ? undefined : invalid
  if (t.workerStart || t.run || t.providerRecovery || t.sleepCopy || t.together || t.branchRetry) return invalid
  const owner = taskForQuest(q.id, saved.owner) as KeptTask | undefined
  if (!owner?.run) return invalid
  const offer = { ...t, together: true, sleepCopy: saved.copy, run: { ...owner.run, ended: saved.offered } }
  if (borrowedFrom(q, offer, true, true)?.owner !== owner) return invalid
  return completedSiblings(q, offer).length >= 2 ? undefined : invalid
}

export async function validateSiblingStart(p: Project, q: Kept, t: KeptTask, intent: WorkerStart) {
  const saved = t.parked?.siblingMerge
  const changed = { why: "Check the saved repair, completed siblings and current worker assignment." }
  if (!saved?.stamp || !q || intent.phase !== "submit" || !intent.token) return changed
  const branch = branchOf(q) + "-" + t.n + "-" + hash(`${q.starts ?? 0} `).slice(0, 5)
  const task = taskForQuest(q.id, t.id) as KeptTask | undefined
  const owns = () => task?.workerStart === intent && task.parked === t.parked && taskForQuest(q.id, t.id) === task &&
    intent.phase === "submit" && intent.branch === branch && intent.base === "origin/" + branch + "-parked"
  if (!owns()) return { why: "Verify the confirmed repair intent, destination branch and published pickup." }
  const structural = precheckSiblingStart(p, q, t)
  if (structural) return { why: structural }
  const original = get("server", saved.copy.server)
  const pinned = !original && tasksOf(q)
  const retired = !original && await verifyRetiredSibling(p, q, t, intent)
  if (retired && !retired.ok) return { why: retired.why }
  const origin = retired ? retired.origin : undefined
  if (retired && !/^[a-f0-9]{64}$/.test(retired.origin)) return { why: "Verify the original rental identity." }
  let rechecked: (() => boolean) | undefined
  const initial = siblingOffer(p, q, t, origin)
  if (!initial) return { why: "Check the sleep copy, unsent offer, terminal owner and proved sibling turns." }
  const { offer, owner, siblings } = initial
  const current = () => {
    const now = fresh(q), project = get("project", p.id)
    if (!now || now.project !== p.id || !project || project.archived || project.url !== p.url || project.branch !== p.branch ||
        !owns() || (retired && !retired.current()) || (rechecked && !rechecked())) return false
    if (pinned) {
      const tasks = tasksOf(now)
      if (tasks.length !== pinned.length || tasks.some((x, i) => x !== pinned[i]) ||
          new Set(tasks.map(x => x.n)).size !== tasks.length) return false
      const copy = saved.copy
      if ((all("task") as KeptTask[]).some(x => x.id !== t.id &&
          (x.parked?.thread === copy.thread || x.providerRecovery?.thread === copy.thread ||
            (x.quest !== q.id && x.run?.thread === copy.thread) ||
            (x.workerStart && (x.workerStart.branch === copy.branch || x.workerStart.branch === branch) &&
              get("quest", x.quest)?.project === p.id)))) return false
    }
    const latest = siblingOffer(p, now, t, origin)
    return latest?.owner === owner && latest.siblings.length === siblings.length && latest.siblings.every((x, i) => x === siblings[i])
  }
  if (!current()) return changed
  let gap: string | undefined
  const recheck = retired ? async () => {
    if (!current()) {
      gap = "Rental history, completed siblings or worker ownership changed during verification."
      return false
    }
    const again = await verifyRetiredSibling(p, q, t, intent)
    if (!again.ok || again.origin !== origin) {
      gap = again.ok ? "The original rental identity changed during verification." : again.why
      return false
    }
    rechecked = again.current
    if (!current()) gap = changed.why
    return !gap
  } : undefined
  if (!await exactSiblingMerge(p, q, offer, siblings, saved.tip, branch + "-parked", recheck))
    return { why: gap ?? "Verify the original branch, parked save, pickup and exact proved sibling merge on the remote." }
  return current() ? { current, retired: !!retired } : changed
}

export async function detachBorrowedRun(p: Project, q: Kept, t: KeptTask) {
  if (t.parked?.siblingMerge || t.parked?.ownedMerge) return false
  const receipt = borrowedFrom(q, t)
  // The first builder and a later repair can have different proved commits
  // on the same thread. Only a fresh owned checkout can prove that advance.
  // The same proof covers several joined siblings when the commits are equal.
  const joined = !!receipt && !get("server", t.run!.server)?.rented && completedSiblings(q, t).length > 1
  if ((!receipt || joined) && t.parked?.unsentRepair && !t.sleepCopy && borrowedFrom(q, t, false, false, true)) {
    const checked = await proveOwnedMerge(p, q, t).catch(() => undefined)
    if (checked?.current()) {
      save("task", { ...t, parked: { ...t.parked, ownedMerge: checked.receipt },
        run: undefined, together: undefined, providerRecovery: undefined } as KeptTask)
      await confirmWrite("task", t.id)
      taskWaits.delete(t.id)
      updateQuestWait(p, q)
      return true
    }
  }
  if (!receipt) return false
  const { owner, history } = receipt
  const r = t.run!, s = get("server", r.server)
  const siblings = completedSiblings(q, t)
  const current = () => {
    const now = fresh(q), project = get("project", p.id)
    const found = now && borrowedFrom(now, t)
    if (found?.owner !== owner || found.history?.peers.length !== history?.peers.length ||
        found.history?.later.length !== history?.later.length ||
        history?.peers.some((x, i) => found.history?.peers[i] !== x) ||
        history?.later.some((x, i) => found.history?.later[i] !== x)) return false
    return now?.project === p.id && now.starts === q.starts && now.commit === q.commit && project && !project.archived &&
      project.url === p.url && project.branch === p.branch && taskForQuest(q.id, t.id) === t
  }
  if (!current()) return true
  // The former task retains its own receipt. If its checkout still exists,
  // verify that it is terminal and fully pushed before relinquishing it.
  const asleep = sleepingCopy(p, t)
  const backup = t.sleepCopy
  // over(run) stamped the time of the offer on a copy of the finished run.
  // A check returned after the rental went to sleep cannot have a repair
  // checkout from that sleep. Never apply this to a submitted or earlier offer.
  const returned = q.events?.findLast(e => e.what === "back")?.at
  const idle = s?.rented?.idle_since
  const offeredDuringSleep = () => {
    const worker = get("server", r.server), rental = worker?.rented
    return !backup && t.parked?.unsentRepair && t.parked.why === r.server + " was switched off." &&
      owner.proved === owner.commit && !!idle && !!returned && owner.run!.ended! < idle &&
      idle < returned && returned <= r.ended! && fresh(q)?.events?.findLast(e => e.what === "back")?.at === returned &&
      !worker?.on && !worker?.agent?.connected && rental?.state === "asleep" && !rental.why &&
      rental.project === p.id && rental.idle_since === idle && rental.made <= r.started
  }
  if (backup && (backup.thread !== r.thread || backup.branch !== r.branch || backup.server !== r.server ||
      backup.commit !== owner.commit || owner.proved !== owner.commit || !s?.rented || s.rented.made !== backup.made ||
      backup.made > r.started || backup.asleep < r.ended!)) return false
  const later = offeredDuringSleep()
  const revision = s && !asleep && !later && await terminalRevision(p, t, true)
  let recheck: (() => Promise<boolean>) | undefined
  if (asleep) {
    if (!s || s.on || s.agent?.connected || asleep !== owner.commit) return false
    recheck = async () => sleepingCopy(p, t) === asleep
  } else if (s && !later) {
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
  } else if (!later && (!/^a37-[a-f0-9]{6}$/.test(r.server) || (!t.parked?.unsentRepair && t.parked?.why !== `${r.server} did not answer.`))) return false
  const B = branchOf(q)
  const sibling = siblings.length === 1 ? siblings[0] : undefined
  const before = t.parked?.unsentRepair && !t.branchRetry ? Math.floor(Math.min(q.at, q.wished ?? q.at) / 1000) : 0
  const next = hash(`${q.starts ?? 0} `).slice(0, 5)
  const chain = history?.peers.map(x => x.commit!) ?? []
  const checked = await gitRead(p, `[ "$(git remote get-url origin)" = "$URL" ]
prior=""
for tip in $CHAIN; do
  if [ -n "$prior" ]; then git merge-base --is-ancestor "$prior" "$tip"; fi
  prior="$tip"
done
git merge-base --is-ancestor "$SOURCE" "$QUEST"
if [ -n "$ADVANCE" ]; then git merge-base --is-ancestor "$QUEST" "$ADVANCE"; fi
refs=$(git ls-remote --refs origin "refs/heads/$B" "refs/heads/$OLD" "refs/heads/$B-$N-*" "$PARKED")
while read -r oid ref; do
  if [ "$ref" = "$PARKED" ] && [ "$oid" = "$BACKUP" ]; then echo "@backup"; continue; fi
  if [ -n "$CHAIN" ] && [ "$ref" = "refs/heads/$OLD" ] && [ "$oid" != "$SOURCE" ]; then
    git merge-base --is-ancestor "$SOURCE" "$oid"
    git merge-base --is-ancestor "$oid" "$QUEST"
  fi
  # A reused number can have unrelated branches. Only a local fetch recorded
  # before this wish can exclude one. Never ignore our actual destination.
  if [[ "$ref" == "refs/heads/$B-$N-"* && "$ref" != "refs/heads/$B-$N-$NEXT" && "$BEFORE" -gt 0 ]]; then
    suffix=\${ref##*-}
    if [[ "$suffix" =~ ^[a-z0-9]{5}$ ]]; then
      tracked="refs/remotes/origin/\${ref#refs/heads/}"
      last=$(git reflog show -1 --date=unix --format='%H %gD' "$tracked")
      stamp=\${last##*@\\{}; stamp=\${stamp%\\}}
      if [[ "$last" = "$oid $tracked@{$stamp}" && "$stamp" =~ ^[0-9]+$ && "$stamp" -lt "$BEFORE" ]]; then continue; fi
    fi
  fi
  printf '%s\\t%s\\n' "$oid" "$ref"
done <<< "$refs"`,
    { URL: p.url, CHAIN: chain.join(" "), SOURCE: owner.commit!, QUEST: q.commit!, ADVANCE: sibling?.commit ?? "",
      BEFORE: String(before), NEXT: next, BACKUP: backup?.commit ?? "", B, OLD: r.branch!, N: String(t.n), PARKED: parkedRef(r) },
    { need: [...chain, owner.commit!, q.commit!, sibling?.commit ?? ""] })
  const refs = checked.out.trim().split("\n")
  if (backup) {
    const index = refs.indexOf("@backup")
    if (index < 0) return false
    refs.splice(index, 1)
  }
  const advanced = !refs.includes(`${q.commit}\trefs/heads/${B}`)
  const source = (x: { commit?: string }) => refs.includes(`${x.commit}\trefs/heads/${r.branch}`)
  if (!checked.ready || !checked.ok || refs.length !== 2 || (!source(owner) && history?.later.filter(source).length !== 1) ||
      (advanced && sibling && !refs.includes(`${sibling.commit}\trefs/heads/${B}`))) return false
  let parked = t.parked
  if (advanced && !sibling) {
    const tip = refs.find(ref => ref.endsWith("\trefs/heads/" + B))?.split("\t")[0]
    if (!tip || !parked || !backup || !asleep || siblings.length < 2) return false
    const stamp = mergeStamp(p, q, t, owner, siblings, tip)
    if (!stamp || !await exactSiblingMerge(p, q, t, siblings, tip).catch(() => false)) return false
    parked = { ...parked, siblingMerge: { tip, owner: owner.id, offered: r.ended!, copy: backup, stamp } }
  }
  if (recheck && !await recheck()) return false
  const latest = get("server", r.server)
  const now = fresh(q)
  const receipts = now && completedSiblings(now, t)
  const merged = parked?.siblingMerge
  if (!now || !current() || (later && !offeredDuringSleep()) ||
      (asleep && (latest?.on || latest?.agent?.connected || sleepingCopy(p, t) !== asleep)) ||
      (advanced && (!receipts || receipts.length !== siblings.length || receipts.some((x, i) => x !== siblings[i]))) ||
      (merged && mergeStamp(p, now, t, owner, siblings, merged.tip) !== merged.stamp) ||
      (latest && originOf(latest, p)) !== (s && originOf(s, p))) return true
  // Preserve the parked reference for ordinary pickup if the remote advances.
  // Next tick recomputes the attempt key and starts on the repair's own branch.
  save("task", { ...t, parked, run: undefined, together: undefined, providerRecovery: undefined, sleepCopy: undefined } as KeptTask)
  await confirmWrite("task", t.id)
  taskWaits.delete(t.id)
  updateQuestWait(p, q)
  return true
}
