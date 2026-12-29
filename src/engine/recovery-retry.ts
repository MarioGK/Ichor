/** Safe, owner-confirmed recovery retry for tasks held on a working quest. */
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { openQuestionForThread, unsentAnswerForThread } from "../ask.ts"
import { gitRead } from "../git.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { parkedRef } from "../park.ts"
import type { QuestDecision } from "../quest-decision.ts"
import { isRecoveryReviewWait, markTechnical, type TaskRecoveryHold } from "../recovery-hold.ts"
import { confirmWrite, get, save, taskForQuest } from "../store.ts"
import { sending } from "../thread-sending.ts"
import type { Project } from "../types.ts"
import { branchOf, fresh, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import {
  activeLaunchBackoff,
  clearLaunchBackoff,
  isLaunchEscalated,
  LAUNCH_CANCEL_LIMIT,
  launchBackoffState,
} from "./launch-backoff.ts"
import { pickupHold, workerRepairs } from "./parked-pickup.ts"
import { withWord } from "./threads.ts"
import { taskWaits, updateQuestWait } from "./waits.ts"
import { attemptKey } from "./worker-start.ts"

const commit = (id?: string): id is string => !!id && sameGitObjectFormat(id) && !/^0+$/.test(id)
const recovering = new Set<string>()

/** Owner-facing recovery hold summary when a waiting task is blocked for owner review. */
export function taskRecoveryHold(q: Kept, t: KeptTask): TaskRecoveryHold | undefined {
  return markTechnical(storedHold(q, t), q.why, t.n)
}

function storedHold(q: Kept, t: KeptTask): TaskRecoveryHold | undefined {
  if (t.state !== "waiting" || t.workerStart) return undefined

  const hold = pickupHold(q, t)
  if (hold?.owner) {
    if (t.parked?.siblingMerge && t.parked?.unsentRepair && t.tries === 0 && !t.run && !t.workerStart) {
      return {
        kind: "siblingMerge",
        attempts: workerRepairs(q, t),
        maxAttempts: 3,
        zeroStart: true,
        ...(t.parked.branch && { branch: t.parked.branch }),
        hasReceipt: true,
        reason: hold.wait,
      }
    }
    const branch = t.parked?.branch
    return {
      kind: "parked",
      attempts: workerRepairs(q, t) + (t.providerRecovery?.attempts ?? 0),
      maxAttempts: 3,
      ...(branch && { branch }),
      hasReceipt: !!t.failedRepair || !!t.parked?.siblingMerge,
      reason: hold.wait,
    }
  }

  if (t.providerRecovery?.phase === "blocked" &&
      (t.providerRecovery.attempts >= 3 || isRecoveryReviewWait(t.providerRecovery.why))) {
    const branch = t.parked?.branch ?? t.run?.branch
    return {
      kind: "provider",
      attempts: t.providerRecovery.attempts,
      maxAttempts: 3,
      ...(branch && { branch }),
      hasReceipt: !!t.failedRepair,
      reason: t.providerRecovery.why,
    }
  }

  const key = attemptKey(q, t)
  if (isLaunchEscalated(key)) {
    const state = launchBackoffState(key)!
    const wait = activeLaunchBackoff(key)!
    const branch = t.parked?.branch
    return {
      kind: "launch",
      attempts: state.count,
      maxAttempts: LAUNCH_CANCEL_LIMIT,
      ...(branch && { branch }),
      hasReceipt: !!t.parked?.siblingMerge || !!t.failedRepair,
      reason: wait.wait,
    }
  }

  return undefined
}

export function ownerRecoveryTasks(q: Kept, tasks: KeptTask[]): KeptTask[] {
  return tasks.filter(t => !!taskRecoveryHold(q, t) && !liveWorkReason(q, tasks, t))
}

export function hasOwnerRecoveryHold(q: Kept, tasks: KeptTask[]): boolean {
  return q.state === "working" && ownerRecoveryTasks(q, tasks).length > 0
}

/** True when a held task's ended run belongs to a permanently removed server with no sealed receipt to replay. */
export function isRetiredUnreceiptedRun(t: KeptTask): boolean {
  return !!t.run?.ended && !get("server", t.run.server) && !t.failedRepair && !t.sleepCopy && !t.parked?.siblingMerge
}

/** Verify that the quest branch preserves completed peer work and quest base before detaching a retired-worker run. */
export async function verifyRetiredRunOnBranch(
  p: Project,
  q: Kept,
  tasks: KeptTask[],
  t: KeptTask,
): Promise<{ ok: true; tip: string; hasRemoteWork: boolean } | { ok: false; why: string }> {
  const questCommit = q.commit
  if (questCommit && !commit(questCommit)) return { ok: false, why: "Quest base commit is invalid." }
  const peerCommits: string[] = []
  for (const peer of tasks) {
    if (peer.id === t.id || peer.state !== "done" || !peer.commit) continue
    const sameThread = !!t.run?.thread && peer.run?.thread === t.run.thread
    const sameBranch = !!t.run?.branch && peer.run?.branch === t.run.branch
    if (!sameThread && !sameBranch) continue
    if (!commit(peer.commit)) return { ok: false, why: `Completed task ${peer.n} commit is invalid.` }
    if (!peerCommits.includes(peer.commit)) peerCommits.push(peer.commit)
  }
  const B = branchOf(q)
  const oldBranch = t.parked?.branch ?? t.run?.branch ?? ""
  const parkThread = t.parked?.thread ?? t.run?.thread ?? ""
  const parkRef = parkThread ? parkedRef({ thread: parkThread }) : ""
  const script = `export GIT_NO_REPLACE_OBJECTS=1
[ "$(git remote get-url origin)" = "$URL" ] || { echo @url; exit 0; }
[ "$(git remote get-url --push origin)" = "$URL" ] || { echo @url; exit 0; }
[ "$(git rev-parse --is-shallow-repository)" = false ] || { echo @shallow; exit 0; }
refs=$(git ls-remote --refs origin "refs/heads/$B" \${OLD:+"refs/heads/$OLD"} \${PARKED:+"$PARKED"})
line=$(printf '%s\\n' "$refs" | awk -v r="refs/heads/$B" '$2 == r')
[ -n "$line" ] || { echo @missing; exit 0; }
[ "$(printf '%s\\n' "$line" | wc -l | tr -d ' ')" = 1 ] || { echo @missing; exit 0; }
tip=$(printf '%s\\n' "$line" | cut -f1)
[ -n "$tip" ] || { echo @missing; exit 0; }
git show -s --format=%H "$tip" >/dev/null
if [ -n "$QUEST" ]; then
  git merge-base --is-ancestor "$QUEST" "$tip" || { echo @quest; exit 0; }
fi
if [ -n "$PEERS" ]; then
  while IFS= read -r c; do
    [ -z "$c" ] && continue
    git merge-base --is-ancestor "$c" "$tip" || { echo @peer; exit 0; }
  done <<< "$PEERS"
fi
remote_work=0
if [ -n "$OLD" ] && printf '%s\\n' "$refs" | awk -v r="refs/heads/$OLD" '$2 == r { found=1 } END { exit !found }'; then
  remote_work=1
elif [ -n "$PARKED" ] && printf '%s\\n' "$refs" | awk -v r="$PARKED" '$2 == r { found=1 } END { exit !found }'; then
  remote_work=1
fi
printf '@ok %s %s\\n' "$tip" "$remote_work"`
  const result = await gitRead(p, script, {
    URL: p.url,
    B,
    QUEST: questCommit ?? "",
    PEERS: peerCommits.join("\n"),
    OLD: oldBranch,
    PARKED: parkRef,
  }, {
    need: [...peerCommits, ...(questCommit ? [questCommit] : [])],
    ...(t.repo && { repo: t.repo }),
  }).catch(() => undefined)
  if (!result || !result.ready || !result.ok || result.lost) {
    return { ok: false, why: "Could not verify the quest branch in Git." }
  }
  const out = result.out.trim()
  if (out === "@url") return { ok: false, why: "Repository origin URL does not match this workspace." }
  if (out === "@shallow") return { ok: false, why: "Cannot verify recovery against a shallow clone." }
  if (out === "@missing") return { ok: false, why: `Quest branch ${B} was not found on origin.` }
  if (out === "@quest") return { ok: false, why: `Quest base commit is not an ancestor of origin/${B}.` }
  if (out === "@peer") return { ok: false, why: `Completed builder commit is not an ancestor of origin/${B}.` }
  if (!out.startsWith("@ok ")) return { ok: false, why: "Could not verify completed work on the quest branch." }
  const parts = out.slice(4).trim().split(/\s+/)
  const tip = parts[0] ?? ""
  const remoteFlag = parts[1]
  const refCommit = questCommit ?? peerCommits[0]
  if (!commit(tip) || (refCommit && !sameGitObjectFormat(refCommit, tip)) || (remoteFlag !== "0" && remoteFlag !== "1")) {
    return { ok: false, why: "Quest branch tip returned by Git is invalid." }
  }
  return { ok: true, tip, hasRemoteWork: remoteFlag === "1" }
}

/** Verify that the saved sibling-merge commit (and quest base commit when set) are ancestors of origin/$B. */
export async function verifySiblingMergeOnBranch(
  p: Project,
  q: Kept,
  t: KeptTask,
): Promise<{ ok: true; tip: string } | { ok: false; why: string }> {
  const saved = t.parked?.siblingMerge?.copy?.commit
  if (!commit(saved)) return { ok: false, why: "Saved sibling merge commit is missing or invalid." }
  const questCommit = q.commit
  if (questCommit && !commit(questCommit)) return { ok: false, why: "Quest base commit is invalid." }
  const B = branchOf(q)
  const script = `export GIT_NO_REPLACE_OBJECTS=1
[ "$(git remote get-url origin)" = "$URL" ] || { echo @url; exit 0; }
[ "$(git remote get-url --push origin)" = "$URL" ] || { echo @url; exit 0; }
[ "$(git rev-parse --is-shallow-repository)" = false ] || { echo @shallow; exit 0; }
line=$(git ls-remote --refs origin "refs/heads/$B")
[ -n "$line" ] || { echo @missing; exit 0; }
[ "$(printf '%s\\n' "$line" | wc -l | tr -d ' ')" = 1 ] || { echo @missing; exit 0; }
tip=$(printf '%s\\n' "$line" | cut -f1)
ref=$(printf '%s\\n' "$line" | cut -f2)
[ -n "$tip" ] && [ "$ref" = "refs/heads/$B" ] || { echo @missing; exit 0; }
git show -s --format=%H "$tip" >/dev/null
git merge-base --is-ancestor "$SAVED" "$tip" || { echo @saved; exit 0; }
if [ -n "$QUEST" ]; then
  git merge-base --is-ancestor "$QUEST" "$tip" || { echo @quest; exit 0; }
fi
printf '@ok %s\\n' "$tip"`
  const result = await gitRead(p, script, {
    URL: p.url,
    B,
    SAVED: saved,
    QUEST: questCommit ?? "",
  }, {
    need: [saved, ...(questCommit ? [questCommit] : [])],
  }).catch(() => undefined)
  if (!result || !result.ready || !result.ok || result.lost) {
    return { ok: false, why: "Could not verify the quest branch in Git." }
  }
  const out = result.out.trim()
  if (out === "@url") return { ok: false, why: "Repository origin URL does not match this workspace." }
  if (out === "@shallow") return { ok: false, why: "Cannot verify recovery against a shallow clone." }
  if (out === "@missing") return { ok: false, why: `Quest branch ${B} was not found on origin.` }
  if (out === "@saved") return { ok: false, why: `Saved commit is not an ancestor of origin/${B}.` }
  if (out === "@quest") return { ok: false, why: `Quest base commit is not an ancestor of origin/${B}.` }
  if (!out.startsWith("@ok ")) return { ok: false, why: "Could not verify the saved commit on the quest branch." }
  const tip = out.slice(4).trim()
  if (!commit(tip) || !sameGitObjectFormat(saved, tip)) {
    return { ok: false, why: "Quest branch tip returned by Git is invalid." }
  }
  return { ok: true, tip }
}

function liveWorkReason(q: Kept, tasks: KeptTask[], t: KeptTask): string | undefined {
  if (t.workerStart) return `Task ${t.n} still has a pending launch.`
  if (t.run && !t.run.ended) return `Task ${t.n} still has a running worker.`
  if (t.check && !t.check.ended) return `Task ${t.n} still has a running check.`
  if (t.providerRecovery?.stop) return `Task ${t.n} has an unconfirmed or denied worker stop.`
  const threads = [...new Set([t.parked?.thread, t.run?.thread, t.providerRecovery?.thread].filter((x): x is string => !!x))]
  const branches = [...new Set([t.parked?.branch, t.run?.branch, t.providerRecovery?.branch].filter((x): x is string => !!x))]
  for (const thread of threads) {
    if (sending.has(thread)) return `Task ${t.n} still has a message in flight.`
    if (openQuestionForThread(q, thread)) return `Task ${t.n} still has an open question.`
    if (unsentAnswerForThread(q, thread)) return `Task ${t.n} still has an unsent answer.`
    if (unsentCorrectionForThread(q, thread)) return `Task ${t.n} still has an unsent correction.`
  }
  for (const other of tasks) {
    if (other.id === t.id || !other.run || other.run.ended) continue
    if (threads.includes(other.run.thread)) return `Another task is still active on task ${t.n}'s thread.`
    if (other.run.branch && branches.includes(other.run.branch)) {
      return `Another task is still active on task ${t.n}'s branch.`
    }
  }
  return undefined
}

/** Archive recovery state and re-queue held tasks on a working quest after owner confirmation. */
export async function recoverHeldTasks(
  p: Project,
  q: Kept,
  opts: { by?: string; decision?: QuestDecision; text?: string },
): Promise<{ ok: true; recovered: number } | { ok: false; why: string }> {
  if (p.archived) return { ok: false, why: "This workspace is archived. Bring it back first." }
  if (q.state !== "working") return { ok: false, why: "This quest is no longer working." }
  if (q.resuming || q.voiceHold || q.voiceLaunch || q.workerStart) {
    return { ok: false, why: "This quest has a pending step. Wait for it to finish before retrying." }
  }
  const tasks = tasksOf(q) as KeptTask[]
  const held = ownerRecoveryTasks(q, tasks)
  if (!held.length) return { ok: false, why: "No task is held for recovery review." }

  for (const t of held) {
    const busyWhy = liveWorkReason(q, tasks, t)
    if (busyWhy) return { ok: false, why: busyWhy }
  }

  if (recovering.has(q.id)) return { ok: false, why: "Recovery retry is already running for this quest." }
  recovering.add(q.id)
  try {
    const snapshots = held.map(t => ({
      t,
      hold: taskRecoveryHold(q, t)!,
      oldKey: attemptKey(q, t),
      retiredUnreceipted: isRetiredUnreceiptedRun(t),
    }))
    const verifiedTips = new Map<string, string>()
    const remoteWork = new Map<string, boolean>()
    for (const { t, hold, retiredUnreceipted } of snapshots) {
      if (hold.kind === "siblingMerge") {
        const verified = await verifySiblingMergeOnBranch(p, q, t)
        if (!verified.ok) return { ok: false, why: verified.why }
        verifiedTips.set(t.id, verified.tip)
      } else if (retiredUnreceipted) {
        const verified = await verifyRetiredRunOnBranch(p, q, tasks, t)
        if (!verified.ok) return { ok: false, why: verified.why }
        verifiedTips.set(t.id, verified.tip)
        remoteWork.set(t.id, verified.hasRemoteWork)
      }
    }

    // Recheck synchronously after async Git reads before mutating any record.
    const projectNow = get("project", p.id)
    if (!projectNow || projectNow.archived || fresh(q) !== q || q.state !== "working") {
      return { ok: false, why: "This quest has changed. Open it again to review it." }
    }
    const tasksNow = tasksOf(q) as KeptTask[]
    for (const { t, hold, retiredUnreceipted } of snapshots) {
      if (taskForQuest(q.id, t.id) !== t || taskRecoveryHold(q, t)?.kind !== hold.kind ||
          isRetiredUnreceiptedRun(t) !== retiredUnreceipted) {
        return { ok: false, why: "This quest has changed. Open it again to review it." }
      }
      const busyWhy = liveWorkReason(q, tasksNow, t)
      if (busyWhy) return { ok: false, why: busyWhy }
    }

    const savedTasks: KeptTask[] = []
    for (const { t, hold, oldKey, retiredUnreceipted } of snapshots) {
      const verifiedTip = verifiedTips.get(t.id)
      const entry = {
        at: Date.now(),
        ...(opts.by && { by: opts.by }),
        kind: hold.kind,
        reason: hold.reason,
        ...(verifiedTip && { verifiedTip }),
        ...(t.run && { run: t.run }),
        ...(t.parked && { parked: t.parked }),
        ...(t.workerRepairs && { workerRepairs: t.workerRepairs }),
        ...(t.siblingCancelled && { siblingCancelled: t.siblingCancelled }),
        ...(t.collisionRetry && { collisionRetry: t.collisionRetry }),
        ...(t.providerRecovery && { providerRecovery: t.providerRecovery }),
      }
      const siblingMerge = hold.kind === "siblingMerge"
      const detachRetired = !siblingMerge && retiredUnreceipted
      const hasFailedRepairClaim = !!(t.providerRecovery as (KeptTask["providerRecovery"] & { failedRepair?: string }) | undefined)?.failedRepair
      const parkedThread = t.parked?.thread ?? t.run?.thread
      const parkedBranch = t.parked?.branch ?? t.run?.branch
      const keptParked = detachRetired && remoteWork.get(t.id) && parkedThread
        ? {
            thread: parkedThread,
            ...(parkedBranch && { branch: parkedBranch }),
            ...(t.parked?.said && { said: t.parked.said }),
          }
        : undefined
      const next: KeptTask = {
        ...t,
        recoveryHistory: [...(t.recoveryHistory ?? []), entry].slice(-20),
        // Preserve branchRetry when a sealed failedRepair receipt binds it.
        ...(t.failedRepair ? {} : { branchRetry: (t.branchRetry ?? 0) + 1 }),
        workerRepairs: undefined,
        collisionRetry: undefined,
        siblingCancelled: undefined,
        modelWhy: undefined,
        stepFails: undefined,
        why: undefined,
        ...(siblingMerge
          ? {
              parked: undefined,
              sleepCopy: undefined,
              together: undefined,
              retryRun: undefined,
              providerRecovery: undefined,
            }
          : detachRetired
            ? {
                run: undefined,
                parked: keptParked,
                sleepCopy: undefined,
                together: undefined,
                retryRun: undefined,
                providerRecovery: undefined,
              }
            : {
                ...(t.providerRecovery && {
                  providerRecovery: {
                    ...t.providerRecovery,
                    attempts: hasFailedRepairClaim ? 1 : 0,
                    phase: "waiting" as const,
                    why: "",
                    retryAt: undefined,
                  },
                }),
              }),
      }
      clearLaunchBackoff(oldKey)
      const saved = save("task", next) as KeptTask
      clearLaunchBackoff(attemptKey(q, saved))
      taskWaits.delete(saved.id)
      savedTasks.push(saved)
    }

    await Promise.all(savedTasks.map(s => confirmWrite("task", s.id)))
    if (get("project", p.id)?.archived || fresh(q)?.state !== "working") {
      return { ok: true, recovered: savedTasks.length }
    }
    const note = opts.text?.trim()
    const curQ = fresh(q) ?? q
    if (note) save("quest", { ...curQ, ...withWord(curQ, note) } as Kept)
    updateQuestWait(
      p,
      fresh(q) ?? q,
      { what: "resumed", decision: opts.decision },
      ...(note ? [{ what: "added" as const, why: note, ...(opts.by && { who: opts.by }), direct: true }] : []),
    )
    const { wakeTask } = await import("../quests.ts")
    if (!get("project", p.id)?.archived && fresh(q)?.state === "working") {
      for (const s of savedTasks) wakeTask(q.id, s.id)
    }
    return { ok: true, recovered: savedTasks.length }
  } finally {
    recovering.delete(q.id)
  }
}
