/** A finished part goes on the branch of its quest. */
import { git } from "../git.ts"
import { mergeProve } from "../proving.ts"
import { required } from "../proof-scope.ts"
import { get, taskForQuest, save } from "../store.ts"
import type { MergeFrom, Project, Proof, Quest, Task } from "../types.ts"
import { type Kept, type KeptTask, hash, clean, tasksOf, branchOf, fresh, parseFiles, unchanged } from "./kept.ts"
import { record, stepEvent } from "./record.ts"
import { mainFrom } from "./say.ts"
import { sending, settle, halt, over } from "./threads.ts"
import { taskWaits, wait, gitWait, updateQuestWait } from "./waits.ts"
import { addRepairTask } from "./orders.ts"
import { noteAhead, clashWhy } from "./turn.ts"
import { takeShots, sendBack } from "./part.ts"
import { rerunQuestIfBusy } from "../quests.ts"

export const TASK_MERGES = 4

export const FETCH_COMMIT = `git cat-file -e "$COMMIT^{commit}" 2>/dev/null || git fetch -q origin "$COMMIT" 2>/dev/null || true`
export const TASK_CONFLICT_SH = `for f in "\${ufiles[@]}"; do printf '@file %s\\n' "$f"; done
last=""
[ \${#ufiles[@]} -eq 0 ] || last=$(git log -1 --format=%H "$COMMIT..origin/$B" -- "\${ufiles[@]}" 2>/dev/null || true)
if [ -n "$last" ] && git merge-base --is-ancestor "$last" "origin/$MAIN" 2>/dev/null; then
  echo @from_main
else
  echo @from_task
fi
git merge-base --is-ancestor "origin/$MAIN" "origin/$B" 2>/dev/null || printf '@ahead %s\\n' "$(git log -1 --format='%s' "origin/$MAIN" 2>/dev/null | head -n 1)"
echo @conflict`

/** Sends a conflicting task branch back into its builder thread without counting a merit try. */
export async function taskMergeConflict(p: Project, q: Kept, now: KeptTask, B: string, out: string) {
  const files = parseFiles(out)
  const mergeTries = (now.mergeTries ?? 0) + 1
  const fileList = files.length ? files.join(", ") : "the conflicting files"
  const why = `Your branch does not merge with origin/${B} (${fileList}).`
  const from: MergeFrom = /^@from_main$/m.test(out) ? mainFrom(fresh(q) ?? q) : "task"
  record(q, { what: "again", n: now.n, server: now.run?.server, model: now.run?.model, cause: "merge", from, why })
  if (mergeTries > TASK_MERGES) {
    if (now.run) void settle(now.run)
    taskWaits.delete(now.id)
    const tried = [...(now.tried ?? []), clean(why, 10_000)]
    save("task", { ...now, state: "stuck", why: `Could not merge with origin/${B} after ${TASK_MERGES} tries (${fileList}).`, tried, mergeTries, commit: undefined, base: undefined, proofTarget: undefined, proved: undefined, agentProve: undefined, checked: undefined, notes: undefined, shots: undefined, result: undefined, checkTries: 0, retryRun: undefined, retryProof: undefined, retryMerge: undefined, parked: undefined } as KeptTask)
    return
  }
  const waiting = save("task", {
    ...now, state: "waiting", why, mergeTries,
    commit: undefined, base: undefined, proofTarget: undefined, proved: undefined, agentProve: undefined, checked: undefined, notes: undefined, shots: undefined, result: undefined, check: undefined, checkTries: 0,
    retryRun: !!now.run, retryProof: undefined, retryMerge: { files, questBranch: B }, parked: undefined,
  } as KeptTask) as KeptTask
  if (fresh(q)?.state === "working") {
    const branch = `${B}-${now.n}-${hash(`${q.starts ?? 0} ${now.run?.thread ?? ""}`).slice(0, 5)}`
    await sendBack(p, fresh(q)!, waiting, branch)
  }
}

/** A join of this quest that is not done yet, and that neither is this part nor waits for it. */
export const openJoin = (q: Quest, part: Task) => (tasksOf(q) as KeptTask[]).find(t => t.merge && (t.state === "waiting" || t.state === "running") && t.id !== part.id && !t.after.includes(part.n))

export const TAKE_MAIN_SCRIPT = `git checkout -q -B need "origin/$B"
git merge-base --is-ancestor "origin/$MAIN" HEAD && { echo @noop; exit 0; }
if ! git merge -q --no-edit -m "Merge $MAIN into $B" "origin/$MAIN" >/dev/null 2>&1; then
  git diff --name-only --diff-filter=U | sed 's/^/@file /'
  git merge --abort 2>/dev/null || true
  printf '@subj %s\\n' "$(git log -1 --format='%s' "origin/$MAIN" 2>/dev/null | head -n 1)"
  echo @conflict
  exit 0
fi
git push -q origin "HEAD:refs/heads/$B"`

export const takeMainNoopWhy = (main: string, need: string) =>
  `Needed newer work (${need}), but origin/${main} has no new commits beyond the quest branch yet.`

/**
 * A part cannot go on without work that is on the main branch: it comes to the quest branch now, by a clean merge
 * or by one join that the part waits for. Then the part goes on in its thread, without a counted try.
 * Parts of one quest that need it at the same time wait for the same join.
 */
export async function takeMain(p: Project, q: Kept, t: KeptTask, need: string) {
  const B = branchOf(q), r = t.run!
  stepEvent(q, "branch", t.n)
  const before = openJoin(q, t)
  const m = await git(p, TAKE_MAIN_SCRIPT, { B }, false, t.repo)
  if (!taskForQuest(q.id, t.id) || get("project", p.id)?.archived) return
  if (!m.ready || !m.ok) return wait(fresh(q), gitWait(m.err), t.id)
  const now = taskForQuest(q.id, t.id) as KeptTask | undefined, nq = fresh(q)
  if (!now || now.state !== "running" || !unchanged(now.run, r) || sending.has(r.thread) || (nq?.state !== "working" && nq?.state !== "paused")) return
  if (/^@noop$/m.test(m.out)) {
    const why = takeMainNoopWhy(p.branch, need)
    void settle(r)
    taskWaits.delete(t.id)
    const tried = [...(now.tried ?? []), clean(why, 10_000)]
    record(nq, { what: "again", n: now.n, server: r.server, model: r.model, cause: "merge", from: mainFrom(nq), why })
    save("task", {
      ...now, state: "stuck", run: r, why, tried,
      commit: undefined, base: undefined, proofTarget: undefined, proved: undefined, agentProve: undefined, checked: undefined, notes: undefined, shots: undefined, result: undefined, check: undefined, checkTries: 0,
      retryRun: undefined, retryProof: undefined, retryMerge: undefined, parked: undefined,
    } as KeptTask)
    updateQuestWait(p, nq)
    return
  }
  const files = parseFiles(m.out), subj = /^@subj (.*)$/m.exec(m.out)?.[1]?.trim()
  // No await from this look to the save below, so two parts cannot both find no join.
  const clash = /^@conflict$/m.test(m.out)
  const found = clash ? openJoin(nq, now) ?? (before && taskForQuest(q.id, before.id)?.state === "done" ? before : undefined) : undefined
  const join = found ?? (clash
    ? addRepairTask(nq, [clashWhy(p, B, t.repo)], { merge: true, files, repo: t.repo, other: nq.moved?.by ?? (subj ? `main: ${clean(subj, 180)}` : undefined) })
    : undefined)
  taskWaits.delete(t.id)
  save("task", {
    ...now, state: "waiting", run: r, ...(join && { after: [...new Set([...now.after, join.n])] }),
    // A join that was there before may have begun too early for this part, so then it may ask once more.
    ...(!found && { gotMain: true }),
    commit: undefined, base: undefined, proofTarget: undefined, proved: undefined, agentProve: undefined, checked: undefined, notes: undefined, shots: undefined, result: undefined, check: undefined, checkTries: 0,
    retryRun: true, retryProof: undefined, retryMerge: { files: [], questBranch: B, need }, parked: undefined,
  } as KeptTask)
  updateQuestWait(p, nq)
}

/** Merges exactly `t.commit` into `origin/B`, takes pictures before settling `t.run`, and marks the task done. */
export async function mergeAndFinish(p: Project, q: Kept, t: KeptTask, B: string) {
  if (get("project", p.id)?.archived || !t.commit || t.proved !== t.commit) return
  stepEvent(q, "join", t.n)
  const m = await git(p, `${FETCH_COMMIT}
git checkout -q -B join "origin/$B"
if ! git merge -q --no-edit -m "Quest $N: $TITLE" "$COMMIT" >/dev/null 2>&1; then
  mapfile -d '' -t ufiles < <(git diff --name-only --diff-filter=U -z)
  git merge --abort 2>/dev/null || true
  ${TASK_CONFLICT_SH}
  exit 0
fi
git push -q origin "HEAD:refs/heads/$B"
git merge-base --is-ancestor "origin/$MAIN" HEAD 2>/dev/null || printf '@ahead %s\\n' "$(git log -1 --format='%s' "origin/$MAIN" 2>/dev/null | head -n 1)"`,
    { COMMIT: t.commit, B, N: `${q.n}`, TITLE: t.title }, false, t.repo)
  if (!taskForQuest(q.id, t.id) || get("project", p.id)?.archived) return
  if (!m.ready) return wait(fresh(q), gitWait(m.err), t.id)
  const ahead = /^@ahead (.*)$/m.exec(m.out)
  if (ahead) noteAhead(q, ahead[1] ?? "")
  const now = taskForQuest(q.id, t.id) as KeptTask | undefined, qs = fresh(q)?.state
  if (!now || now.state !== "running" || now.commit !== t.commit || (qs !== "working" && qs !== "paused")) return
  if (/^@conflict$/m.test(m.out)) return taskMergeConflict(p, fresh(q) ?? q, now, B, m.out)
  if (!m.ok) return wait(fresh(q), gitWait(m.err), t.id)
  await takeShots(q, p, now)
  const after = taskForQuest(q.id, t.id) as KeptTask | undefined
  if (get("project", p.id)?.archived || !after || after.state !== "running" || after.commit !== t.commit) return
  // Keep its run and checkout so a shared-test repair can reopen the same thread.
  taskWaits.delete(t.id)
  save("task", { ...after, state: "done", why: undefined, shots: undefined, agentProve: undefined, retryRun: undefined, retryProof: undefined, retryMerge: undefined, parked: undefined } as KeptTask)
  updateQuestWait(p, q, { what: "done", n: after.n, server: after.run?.server })
  rerunQuestIfBusy(q.id)
}

/** A part is only written. It goes on the quest's branch at once, and is compiled and tested together with all the others. */
export async function joinPart(p: Project, q: Kept, t: KeptTask, B: string) {
  const target = t.commit ?? t.proofTarget
  if (get("project", p.id)?.archived || !target) return
  if (t.check && !t.check.ended) void halt(t.check)
  const wants = required((fresh(q) ?? q).scope, t.n, mergeProve(t.prove, t.agentProve))
  const updated = save("task", {
    ...t, check: t.check && (t.check.ended ? t.check : over(t.check)), proved: target,
    proofs: wants.map((what, i): Proof => ({ id: `P${i + 1}`, n: t.n, what, state: "waits" })),
  } as KeptTask) as KeptTask
  if (updated.commit) return mergeAndFinish(p, q, updated, B)
  if (updated.shots?.length && updated.run) await takeShots(q, p, updated)
  const now = taskForQuest(q.id, t.id) as KeptTask | undefined, nq = fresh(q)
  if (!now || now.state !== "running" || now.proofTarget !== target || (nq?.state !== "working" && nq?.state !== "paused")) return
  taskWaits.delete(t.id)
  save("task", { ...now, state: "done", why: undefined, shots: undefined, agentProve: undefined, proofTarget: undefined, parked: undefined, retryRun: undefined, retryProof: undefined } as KeptTask)
  updateQuestWait(p, nq, { what: "done", n: now.n, server: now.run?.server })
  rerunQuestIfBusy(nq.id)
}
