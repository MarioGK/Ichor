/** Step 2: the parts are written side by side. */
import { unsentAnswers } from "../ask.ts"
import { correctedQuestProofs, fixLine, withCommands, type CommandFix } from "../command-fix.ts"
import { git } from "../git.ts"
import { isMultiRepoQuest } from "../repos.ts"
import { required } from "../proof-scope.ts"
import { proveKey } from "../proving.ts"
import { get, taskForQuest, remove, save } from "../store.ts"
import { recordLostTasks, stepIsHeld } from "../stuck.ts"
import type { Project, Task } from "../types.ts"
import { taskFailStore, waitTiming } from "../waits.ts"
import { type Kept, type KeptTask, clean, tasksOf, branchOf, fresh, hasBegun } from "./kept.ts"
import { type Event, move, record, stepEvent, closeWait } from "./record.ts"
import { stuck } from "./say.ts"
import { taskWaits, wait, gitWait } from "./waits.ts"
import { leaveLane } from "./lane.ts"
import { addTask } from "./orders.ts"
import { describeTried } from "./plan.ts"
import { lateBlocker } from "./seraphim.ts"
import { restoreReviewTask } from "./review-refinement.ts"
import { readyTasks } from "./ready-tasks.ts"
import { partsUnsaved } from "./saved-parts.ts"
import { taskStep } from "./part.ts"
import { clearReposTransient, earlyMergeRepos, ensureQuestBranches } from "./quest-repos.ts"
import { deliver } from "./land.ts"
import { busy, once } from "../quests.ts"

export async function earlyMerge(p: Project, q: Kept): Promise<"done" | "stop"> {
  if (isMultiRepoQuest(p, tasksOf(q), q)) return earlyMergeRepos(p, q)
  const movedAt = q.moved?.at
  const B = branchOf(q)
  stepEvent(q, "branch")
  const m = await git(p, `git checkout -q -B early "origin/$B"
if git merge-base --is-ancestor "origin/$MAIN" HEAD; then
  echo @clean
  exit 0
fi
if git merge -q --no-edit -m "Merge $MAIN into $B" "origin/$MAIN" >/dev/null 2>&1; then
  git push -q origin "HEAD:refs/heads/$B"
  echo @newer
  echo @clean
else
  git merge --abort 2>/dev/null || true
  echo @conflict
fi`, { B })
  if (get("project", p.id)?.archived) return "stop"
  if (!m.ready) { wait(fresh(q), gitWait(m.err)); return "stop" }
  const now = fresh(q)
  if (!now || now.state !== "working") return "stop"
  const clearMoved = now.moved?.at === movedAt ? { moved: undefined } : {}
  if (/^@clean$/m.test(m.out)) {
    if (/^@newer$/m.test(m.out)) move(now, { ...clearMoved, joinedMain: true })
    else if ("moved" in clearMoved) move(now, clearMoved)
    return "done"
  }
  // A clash waits until all parts are built. Then it is solved once, just before the Angel, and not again for each quest that lands meanwhile.
  if (/^@conflict$/m.test(m.out)) {
    if ("moved" in clearMoved) move(now, clearMoved)
    return "done"
  }
  if (!m.ok) { wait(now, gitWait(m.err)); return "stop" }
  return "done"
}

// Only fields written by planning are safe. New worker or recovery metadata
// must keep the task until its meaning is known.
const plannedFields = new Set([
  "id", "quest", "n", "repo", "title", "plain", "brief", "role", "optionalMeasurement", "rule",
  "done_means", "prove", "files", "after", "held", "state", "tries",
])

export function onlyTries(t: KeptTask, tasks: Task[], q: Kept) {
  if (t.workerStart || t.providerRecovery) return false
  if (t.role !== "tester" || t.optionalMeasurement !== true || t.state !== "waiting" || t.tries !== 0) return false
  if (t.files?.length || t.after.length || t.held?.length || tasks.some(o => o.after.includes(t.n) || o.held?.some(h => h.n === t.n))) return false
  if (Object.entries(t).some(([key, value]) => value !== undefined && !plannedFields.has(key))) return false
  if (busy.has(`task ${t.id}`) || taskWaits.has(t.id) || stepIsHeld(q, "task", t.n)) return false
  // A valid tester plan includes a command. Only an identical shared command
  // still required on a finished part can stand in for it.
  return (t.prove ?? []).every(w => !!w.run && !w.before && !w.files?.length && !w.page && !w.picture &&
    tasks.some(o => o.state === "done" && required(q.scope, o.n, o.prove ?? []).some(other =>
      JSON.stringify(other) === JSON.stringify(w))))
}

export async function working(p: Project, q: Kept) {
  if (get("project", p.id)?.archived || q.resuming) return
  restoreReviewTask(q)
  // Retiring the Angel neither answers nor dismisses its owner decisions.
  if (q.reviewAddition && (q.questions?.some(item => item.who === "judge" && item.state === "open") ||
      (q.help?.state === "asked" && q.help.mustAsk))) return
  const tasks = tasksOf(q)
  const left = tasks.filter(t => t.state !== "done")
  const current = left.length && left.length < tasks.length ? fresh(q) : undefined
  if (current?.state === "working" && !current.resuming
    && !current.questions?.some(item => item.state === "open") && !unsentAnswers(current).length
    && left.every(t => onlyTries(t, tasks, current))) {
    q = current
    for (const t of left) remove("task", t.id)
    record(q, { what: "step", step: "cut", why: `Left out, so that it holds up nothing: ${left.map(t => t.title).join("; ")}` })
    const key = q.rest?.quest || q.rest?.pageOnly ? "omitted" : "what"
    move(q, { rest: { what: [], ...q.rest, [key]: [...(q.rest?.[key] ?? []), ...left.map(t => t.title)] } })
    return
  }
  if (!tasks.length) {
    if (q.small) {
      addTask(q, {
        title: q.title,
        brief: q.goal,
        role: "builder",
        done_means: "The wish is met and the checks of the repository pass.",
        files: undefined,
        after: [],
      })
      return
    }
    return void move(q, { state: "planning", leader: undefined })
  }
  if (q.small) {
    if (!hasBegun(q, tasks) && (q.began === undefined || q.resetBranch || q.behind?.length)) {
      stepEvent(q, "branch")
      const r = await git(p, `git push -q -f origin "refs/remotes/origin/$MAIN:refs/heads/$B"`, { B: branchOf(q) })
      if (get("project", p.id)?.archived) return
      if (!r.ready) return wait(q, gitWait(r.err))
      if (!r.ok) throw new Error(`The branch of the quest could not be made: ${r.err}`)
      const cleared = move(q, { began: Date.now(), ...(q.ready === undefined && { ready: Date.now() }), resetBranch: undefined, behind: undefined, behindStuck: undefined, behindStopped: undefined, moved: undefined, why: undefined }, ...closeWait(q))
      if (!cleared) return
      q = cleared
    }
  } else if (!hasBegun(q, tasks)) {
    if (q.began === undefined) return
    const multi = isMultiRepoQuest(p, tasks, q)
    if (q.resetBranch || q.behind?.length) {
      // Nothing is on the quest branch yet: bring it to the newest main before the first task.
      stepEvent(q, "branch")
      if (multi) {
        if (await ensureQuestBranches(p, q, tasks, { reset: true }) !== "ok") return
      } else {
        const r = await git(p, `git push -q -f origin "refs/remotes/origin/$MAIN:refs/heads/$B"`, { B: branchOf(q) })
        if (get("project", p.id)?.archived) return
        if (!r.ready) return wait(q, gitWait(r.err))
        if (!r.ok) throw new Error(`The branch of the quest could not be updated: ${r.err}`)
      }
      const cleared = move(q, { resetBranch: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, moved: undefined, why: undefined }, ...closeWait(q))
      if (!cleared) return
      q = cleared
    } else if (multi) {
      // Ensure quest branches exist on every extra repository referenced by planned tasks.
      if (await ensureQuestBranches(p, q, tasks) !== "ok") return
    }
  } else if (isMultiRepoQuest(p, tasks, q)) {
    // Replan or added repair task can introduce another repository after work began.
    if (await ensureQuestBranches(p, q, tasks) !== "ok") return
  }
  for (const t of tasks) if (t.state === "running" || (t as KeptTask).workerStart) startTask(q.id, t.id)
  // Main comes in early only for parts that have not begun: they start from it. Where all are being written already it would only make them
  // clash with their own quest, so it comes once, at the end.
  if (q.moved && !q.small && !q.reviewOnly && tasks.some(t => t.state === "waiting" && !t.run && t.role !== "repair")) {
    if (await earlyMerge(p, q) === "stop") return
    q = fresh(q) ?? q
    if (q.state !== "working" || q.resuming) return
  }
  const cur = tasksOf(q)
  if (hasBegun(q, cur) && q.behind?.length) {
    // Already begun: NEVER push main over its branch, only clear the wait.
    const cleared = move(q, { behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, why: undefined }, ...closeWait(q))
    if (!cleared) return
    q = cleared
  }
  const pendingSmaller = q.help?.case?.what === "twice" && q.help.pending?.do === "smaller"
  for (const t of cur) if (t.state === "running") startTask(q.id, t.id)
  if (!pendingSmaller && cur.some(t => t.state === "waiting")) offerBuilders(q.id)
  const now = tasksOf(q)
  if (now.every(t => t.state === "done")) {
    const curQ = fresh(q)
    if (curQ?.state !== "working") return
    const saving = partsUnsaved(curQ, now)
    if (saving) return saving
    if (lateBlocker(p, curQ)) return
    if (curQ.reviewOnly) return void deliver(p, curQ)
    const last = curQ.events?.at(-1)
    const joinEv: Event[] = last?.what === "step" && last.step === "join" && last.n === undefined ? [] : [{ what: "step", step: "join" }]
    const repos = clearReposTransient(curQ.repos, ["commit", "provedCommit", "smallChecked"])
    return void move(q, { state: "judging", reviewAddition: undefined, judge: undefined, short: undefined, commit: undefined, smallChecked: undefined, provedCommit: undefined, ...(repos && { repos }), tries: 0, why: undefined }, ...closeWait(curQ), ...joinEv)
  }
  const failed = now.filter(t => t.state === "stuck")
  const nowDone = (n: number) => now.find(t => t.n === n)?.state === "done"
  const curQ = fresh(q) ?? q
  const hasHeldTask = now.some(t => (t.state === "stuck" || t.state === "waiting") && stepIsHeld(curQ, "task", t.n))
  const active = now.some(t => t.state === "running" || busy.has(`task ${t.id}`) || (t.state === "waiting" && t.after.every(nowDone)))
  if (failed.length && !active && !hasHeldTask && !pendingSmaller) {
    const tried = describeTried(now)
    if (q.small) {
      return void leaveLane(fresh(q) ?? q, tried || "The fast-lane task could not finish.", failed.at(-1)?.run?.branch)
    }
    if (!q.replanned) {
      for (const t of now) taskWaits.delete(t.id)
      // The new plan names its own proofs. A command that failed at the shared test and could not be put right does not stay with the finished parts.
      const wrong = new Set((q.proofs ?? []).filter(pr => pr.state === "bad" && failed.some(t => (t as KeptTask).together)).map(pr => proveKey(pr.what)))
      if (wrong.size) for (const t of now) if (t.state === "done") save("task", { ...t, prove: t.prove?.filter(w => !wrong.has(proveKey(w))), proofs: t.proofs?.filter(pr => !wrong.has(proveKey(pr.what))) })
      const lostTasks = recordLostTasks(now)
      const scope = curQ.scope && { ...curQ.scope, planned: curQ.scope.planned?.filter(run => !wrong.has(proveKey({ run }))) }
      move(q, { ...(scope && { scope }), state: "planning", leader: undefined, tries: 0, replanned: tried, ...(lostTasks.length && { lostTasks }), why: undefined }, ...closeWait(fresh(q) ?? q), { what: "step", step: "branch" })
    } else {
      stuck(q, `Both plans failed.\nFirst plan: ${q.replanned.slice(0, 900)}\nSecond plan: ${tried.slice(0, 900)}`, "plans")
    }
  }
}

/** Puts the right commands into every part that names the wrong ones, and tells the Angel. */
export function rightCommands(q: Kept, fixes: CommandFix[]) {
  for (const t of tasksOf(q)) { const next = withCommands(t, fixes); if (next) save("task", next) }
  const now = fresh(q)
  const scope = now?.scope && { ...now.scope, planned: now.scope.planned?.map(run => fixes.find(f => f.was === run)?.use ?? run) }
  if (now) save("quest", { ...now, ...(scope && { scope }), ...correctedQuestProofs(now, fixes), testsRighted: [...(now.testsRighted ?? []), ...fixes.map(fixLine)].slice(-10) } as Kept)
}

// Collect quests only after their branch and admission checks. Each task keeps
// its own once/backoff guard through preparation and the shared placement round.
const offered = new Set<string>()
function offerBuilders(id: string) {
  if (!offered.size) queueMicrotask(() => {
    const ids = [...offered]
    offered.clear()
    for (const quest of ids) {
      const q = get("quest", quest)
      if (q?.state === "working") for (const t of readyTasks(tasksOf(q))) startTask(quest, t.id)
    }
  })
  offered.add(id)
}

/** Each task is stepped on its own, so that a slow start holds up nobody. */
export function startTask(quest: string, id: string) {
  if (!taskForQuest(quest, id)) return
  once(`task ${id}`, () => taskStep(quest, id), (why, n) => {
    const t = taskForQuest(quest, id)
    if (!t || t.state === "done") return
    const curQ = get("quest", quest) as Kept | undefined
    if (n < waitTiming.stepTries) {
      wait(curQ, why, id)
      return
    }
    save("task", { ...t, state: "stuck", stepFails: undefined, why, tried: [...(t.tried ?? []), clean(why, 10_000)] })
    if (curQ && curQ.state !== "delivered" && curQ.state !== "stopped" && curQ.state !== "stuck") {
      stuck(curQ, `Task ${t.n} failed after ${n} errors: ${why}`, "error")
    }
  }, taskFailStore(quest, id))
}

export function readPair(x: unknown): { before: string; after: string } | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return undefined
  const rec = x as { before?: unknown; after?: unknown }
  if (typeof rec.before !== "string" || typeof rec.after !== "string") return undefined
  const before = rec.before.trim().slice(0, 4096)
  const after = rec.after.trim().slice(0, 4096)
  return before && after ? { before, after } : undefined
}
