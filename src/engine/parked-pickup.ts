import { carriesRepairBudget, pickupBudgetSpent } from "../failed-repair-attempt.ts"
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { openQuestionForThread, unsentAnswerForThread, wordsTotal } from "../ask.ts"
import { git, gitRead } from "../git.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import type { Wait } from "../models.ts"
import { confirmWrite, get, save, taskForQuest } from "../store.ts"
import * as t3 from "../t3.ts"
import { sending } from "../thread-sending.ts"
import type { Project } from "../types.ts"
import { failBackoffMs } from "../waits.ts"
import { waitUpTo } from "../wait-up-to.ts"
import { eligibleBuilder } from "./builder-dispatch.ts"
import { branchOf, fresh, taskBranch, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { originOf } from "./legacy-start.ts"
import { savedCopy } from "./owned-handoff.ts"
import { stepEvent } from "./record.ts"
import { currentRepair, detachedRepair } from "./unsent-repair.ts"
import { attemptKey, workerSlot } from "./worker-start.ts"
import { previousWorkerWait, readableWorker, terminalRevision } from "./worker-terminal.ts"
import { reconcileWriter, repairReceipt } from "./worker-ownership.ts"
import { gitWait } from "./waits.ts"

const stopped = "Automatic recovery stopped after three attempts. Saved work could not be verified."
const changed = { wait: "The task changed." }
const commit = (id: string) => sameGitObjectFormat(id) && !/^0+$/.test(id)

export function workerRepairs(q: Kept, t: KeptTask) {
  const prior = t.workerRepairs
  if (prior && carriesRepairBudget(t)) return prior.count
  return prior?.key === attemptKey(q, t) ? prior.count : 0
}

export function pickupHold(q: Kept, t: KeptTask): Wait | undefined {
  if (!t.parked || t.workerStart) return
  const repairs = t.workerRepairs
  const count = workerRepairs(q, t)
  // The queue already charged this dispatch. It cannot authorize a fourth
  // attempt or spend the third slot again on a pickup.
  if (t.collisionRetry && detachedRepair(t) && count === 3 && t.collisionRetry.count === count &&
      t.branchRetry === 1 && !repairs?.pickup && !repairs?.scoutQueuedAt) return
  if (count === 3 && t.parked.siblingMerge && t.parked.unsentRepair && t.state === "waiting" &&
      !t.run && !t.providerRecovery && t.tries === 0 && !q.events?.some(e => e.n === t.n && e.what === "begun"))
    return { cause: "owner", owner: true, wait: `Q${q.n} task ${t.n} used all three attempts at automatic recovery (3/3). ` +
      "The detached repair has zero tries, no recorded start and no pending launch. Keep the receipt and branches. " +
      "Review the launch and cancellation records before any further work." }
  if (pickupBudgetSpent(t, attemptKey(q, t), count)) return { wait: stopped, cause: "owner", owner: true }
  if ((carriesRepairBudget(t) || repairs?.key === attemptKey(q, t)) && repairs?.pickup && repairs.pickup.retryAt > Date.now())
    return { wait: repairs.pickup.why, cause: "room" }
}

export function pickupAllowed(q: Kept, t: KeptTask) {
  const thread = t.parked?.thread
  if (!thread || (q.behind?.length && !q.anyway) || !eligibleBuilder(q, t)) return false
  if (tasksOf(q).some(other => other.id !== t.id && other.run && !other.run.ended &&
      (other.run.thread === thread || (other.run.branch && other.run.branch === t.parked?.branch)))) return false
  return !sending.has(thread) && !openQuestionForThread(q, thread) &&
    !unsentAnswerForThread(q, thread) && !unsentCorrectionForThread(q, thread)
}

// Only the verified source itself is accepted as a restart publication.
// A different descendant could contain another writer's unreviewed changes.
export async function repairPickup(p: Project, q: Kept, t: KeptTask, branch: string) {
  const saved = t.providerRecovery?.saved
  if (!saved || saved !== t.failedRepair?.saved || !commit(saved) || !q.commit || !commit(q.commit) || !t.run?.branch) return false
  const result = await gitRead(p, `export GIT_NO_REPLACE_OBJECTS=1
[ "$(git remote get-url --all origin)" = "$URL" ]
git merge-base --is-ancestor "$QUEST" "$SAVED"
git ls-remote --refs origin "refs/heads/$B" "refs/heads/$OLD" "refs/heads/$B-$N-*" "$PARKED"`,
    { URL: p.url, QUEST: q.commit, SAVED: saved, B: branchOf(q), OLD: t.run.branch, N: String(t.n), PARKED: t3.parkedRef(t.run) },
    { need: [q.commit, saved], noFetch: true }).catch(() => undefined)
  const lines = result?.out.trim().split("\n")
  return !!result?.ready && result.ok && !result.lost && lines?.length === 3 &&
    lines.includes(q.commit + "\trefs/heads/" + branchOf(q)) &&
    lines.includes(saved + "\trefs/heads/" + t.run.branch) && lines.includes(saved + "\trefs/heads/" + branch + "-parked")
}

// NEW is stable across process restarts. PICKUP checks an existing publication
// against the required source before attempting another merge or push.
export async function preparePickup(p: Project, q: Kept, t: KeptTask, branch: string, revision?: string):
  Promise<Wait | { base: string; parked: boolean; conflict?: string }> {
  const repair = repairReceipt(t)
  if (repair && (!t.providerRecovery?.saved || t.providerRecovery.saved !== t.failedRepair?.saved)) return previousWorkerWait
  const old = repair && t.parked ? { ...t.parked, snapshot: t.providerRecovery?.saved } : t.parked
  const r = t.run, B = branchOf(q), NEW = branch + "-parked"
  if (!old) return changed
  const slot = workerSlot(p, q, t)
  const sleep = savedCopy(p, t)
  const server = r && get("server", r.server)
  const current = () => {
    const now = fresh(q), s = r && get("server", r.server)
    return now && branchOf(now) === B && slot.unchanged() && !slot.pending() && pickupAllowed(now, t) &&
      wordsTotal(now) === wordsTotal(q) && savedCopy(p, t) === sleep &&
      (!server || (s && originOf(s, p) === originOf(server, p)))
  }
  if (!current()) return changed
  const hold = pickupHold(q, t)
  if (hold) return hold
  // This receipt names a complete join with no parked work. A generic
  // pickup could publish or retire an unexpected save between our checks.
  // Submission re-reads the exact remote join and terminal checkout.
  if (old.ownedMerge) return branch === taskBranch(B, q, t)
    ? { base: "origin/" + B, parked: false } : previousWorkerWait
  // The original pickup returned @none. Never run PICKUP (which can
  // publish a merge) for a collision retry. Both submission probes verify
  // the remote tips and absence of saves again before transport.
  if (t.collisionRetry) {
    const now = fresh(q)
    return now && branch === taskBranch(B, now, t) && currentRepair(p, now, t)
      ? { base: "origin/" + B, parked: false } : previousWorkerWait
  }
  const failed = async (why: string): Promise<Wait> => {
    if (!current()) return changed
    // Share the attempt's durable repair count with preflight recovery.
    const count = workerRepairs(q, t) + 1
    const exhausted = count + (t.providerRecovery?.attempts ?? 0) >= 3
    if (exhausted) why = stopped
    const pickup = { why, retryAt: Date.now() + failBackoffMs(count) }
    const saved = save("task", { ...t, workerRepairs: { key: attemptKey(q, t), count, pickup } } as KeptTask)
    await confirmWrite("task", t.id)
    return taskForQuest(q.id, t.id) === saved
      ? { wait: why, cause: exhausted ? "owner" : "room", ...(exhausted && { owner: true }) }
      : changed
  }
  if ((!r && t.sleepCopy) || (old.snapshot !== undefined && !commit(old.snapshot)) || (sleep && old.snapshot && sleep !== old.snapshot) ||
      (old.verifyTerminal && (!revision || !r)) || (r && (r.thread !== old.thread || !r.ended ||
        (old.branch && old.branch !== r.branch) || (old.from && old.from !== r.server)))) return previousWorkerWait

  // A detached offer still needs the exact save at submission. Require
  // PICKUP to keep it alongside the publication until the quest finishes.
  let expected = old.siblingMerge?.copy.commit ?? sleep ?? ""
  if (r && !old.snapshot && !expected) {
    if (!server || !readableWorker(server, p) || !server.load?.online) return previousWorkerWait
    // Legacy records lack the terminal flag and sometimes the original host.
    // Keep their original NEW name so an interrupted publication is found.
    revision ??= await terminalRevision(p, { ...t, parked: { ...old, from: r.server, branch: r.branch } }, true)
    if (!current()) return changed
    if (!revision) return previousWorkerWait
    const copy = await waitUpTo(
      t3.park(server, r, undefined, { project: p.id, revision }).catch(() => undefined),
      60_000,
    )
    if (!current()) return changed
    if (!copy?.ok || !copy.commit || !commit(copy.commit)) return failed(previousWorkerWait.wait)
    expected = copy.commit
  }
  const recheck = async () => {
    const report = await reconcileWriter(p, fresh(q)!, t, "inspect")
    if (report.state !== "clear" || report.failedRepair !== repair || !report.stillClear?.())
      return { wait: report.why, cause: "owner" as const, owner: true }
  }
  if (repair) {
    const hold = await recheck()
    if (hold || !current()) return hold ?? changed
  }
  stepEvent(q, "branch", t.n)
  const result = await git(p, t3.PICKUP, { B, NEW, OLD: old.branch ?? r?.branch ?? "",
    PARKED: t3.parkedRef(old.snapshot ? { thread: "writer-" + old.snapshot } : old),
    SNAPSHOT: old.snapshot ?? "", EXPECTED_COPY: expected }).catch(() => undefined)
  if (!current()) return changed
  if (!result) return failed("Git did not confirm the saved work.")
  if (!result.ready) {
    const reason = gitWait(result.err)
    return reason.cause === "git" ? { wait: "Waiting for Git to check the saved work.", cause: "git" }
      : reason.owner ? { wait: "Git needs repository access to check the saved work.", cause: "owner", owner: true } : reason
  }
  if (!result.ok || result.lost) {
    // Never pass arbitrary Git or transport diagnostics through to the task.
    const stage = /^Pickup (lookup|fetch|merge-base|merge-tree|commit-tree|push|verification|retirement) failed\b/m.exec(result.err)?.[1]
    return failed(stage ? "Saved work pickup failed during " + stage + "." : "Git could not verify the saved work.")
  }
  const lines = result.out.replace(/^@ready\r?\n/, "").trim().split(/\r?\n/)
  const required = expected || old.snapshot
  if (!required && lines.length === 1 && lines[0] === "@none") return { base: "origin/" + B, parked: false }
  const conflict = lines.length === 2 && old.branch && lines.includes("@conflict " + old.branch) ? old.branch : undefined
  const from = lines.find(line => line.startsWith("@from "))?.slice(6)
  if (!from || !commit(from) || (required && !sameGitObjectFormat(required, from)) || lines.length !== (conflict ? 2 : 1))
    return failed("The saved work did not have a verified pickup commit.")
  if (repair || old.siblingMerge) {
    if (conflict || from !== required)
      return failed("The pickup does not match the verified quest and repair commits.")
    if (repair) {
      if (!await repairPickup(p, q, t, branch))
        return failed("The pickup does not match the verified quest and repair commits.")
      if (!current()) return changed
      const hold = await recheck()
      if (hold || !current()) return hold ?? changed
    }
  }
  return { base: "origin/" + NEW, parked: true, conflict }
}
