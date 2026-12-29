/** Time limits and a single replan that keeps the unfinished work on its quest. */
import { awaitingScout } from "./scout-queue.ts"
import { closeQuestions } from "../ask.ts"
import { canCopyQuest } from "../member-privacy.ts"
import { isAutomatedQuest, nextOrder } from "../campaign.ts"
import { asksOwner, HOUR, ownerTime, spent as minutesOf, stillWriting } from "../clock.ts"
import { giveBack as giveTryBack } from "../tries.ts"
import * as prompts from "../prompts.ts"
import { olderScope, scopeChange } from "../proof-scope.ts"
import { endReview, reviewOf } from "../seraphim.ts"
import { all, remove, save } from "../store.ts"
import { retireReview } from "../t3.ts"
import type { Project, Quest } from "../types.ts"
import { reviewDecision } from "../review-only.ts"
import { type Kept, type KeptTask, clean, tasksOf, fresh } from "./kept.ts"
import { writeQuest, move, closeWait } from "./record.ts"
import { about, stuck } from "./say.ts"
import { halt, over } from "./threads.ts"
import { taskWaits } from "./waits.ts"
import { post } from "./orders.ts"
import { lastTryBranch, leaveLane } from "./lane.ts"
import { testing } from "./together.ts"
import { applyCut, isRestChild } from "./cut.ts"
import { planBlockers } from "./planning.ts"
import { idleForPrerequisite, prerequisiteTime, queuedForPrerequisite } from "./waiting-clock.ts"

// --- The hour ---

/** Safe default: never automatically split running work into "Rest of quest" chains unless explicitly opted in. */
export const autoCut = { on: false }

/** True only when automatic "Rest of quest" follow-ups are enabled and this quest is eligible. */
export const canAutoCut = (q: Kept): boolean =>
  autoCut.on && !isAutomatedQuest(q) && !isRestChild(q) && !q.part && !q.rest?.pageOnly

/** What does not fit into the hour becomes the next quest, so that nothing of the wish is lost. */
export function nextQuest(p: Project, q: Kept, left: string[], done: string[]): Quest {
  // The newest state, so that the words and the count of the words before the cut belong together.
  const from = fresh(q) ?? q
  // The rest of a part stays in its campaign: it must not be cut a second time, and the words of the whole wish stay marked as such.
  const campaign = from.campaign
    ? { ...from.campaign, order: nextOrder(all("quest").filter(o => o.project === p.id), from.campaign.id) }
    : undefined
  const goal = `The rest of quest ${q.n}, which goes live first with: ${done.join("; ")}.\n\nLeft of the wish:\n${left.map(l => `- ${l}`).join("\n")}\n\nThe whole wish, to understand it (what quest ${q.n} did is no part of this one):\n${q.goal}`
  const made = post(p, {
    title: `Rest of quest ${q.n}${canCopyQuest(q) ? `: ${q.title}` : ""}`, hero: q.hero, words: from.words, media: from.media, by: q.by,
    ...(campaign && { campaign }),
    ...(from.part && { part: from.part }),
    goal, after: [q.n],
  })
  // post caps ordinary goals. Keep the full deferred work and original context together.
  return made.goal !== goal ? save("quest", { ...made, goal }) : made
}

/** Keeps the hour: replaces nothing, but decides in time what goes live and what comes next. True when it changed the quest. */
export function keepHour(p: Project, q: Kept): boolean {
  const tasks = tasksOf(q) as KeptTask[]
  if (!q.clock) { move(q, { clock: { from: Date.now() } }); return true }
  const owner = asksOwner(q)
  const c = ownerTime(q.clock, owner)
  if (c) { move(q, { clock: c }); return true }
  // A failed part can send a partially completed quest back to a Leader
  // who cannot plan until a prerequisite lands. Check the same gate as
  // planning, even between saving the dependency and recording its wait.
  const blocked = !!(q.after?.length || q.behind?.length) && idleForPrerequisite(q, tasks) &&
    (q.state === "planning" && !q.resuming ? !q.leader && planBlockers(q).length > 0 : queuedForPrerequisite(q, tasks))
  const clock = prerequisiteTime(q, blocked)
  if (clock) { move(q, { clock }); return true }
  if (owner || blocked) return false
  // Replanning would discard the only identity capable of adopting a late launch.
  if ((q.state === "planning" && q.workerStart) || (q.state === "working" &&
      tasks.some(t => (t.state === "waiting" && t.workerStart) || awaitingScout(q, t)))) return false
  if (q.state === "planning" && !q.advice?.startsWith(prompts.SMALLER) && q.clock?.again && !q.clock.last && q.replanned?.startsWith("Not done in time")) {
    const parts = tasks.filter(x => x.role !== "repair")
    // It was sent back although every part was written. It goes on where it was.
    if (parts.length && parts.every(x => x.state === "done") && parts.some(x => x.role !== "scout")) {
      if (q.leader && !q.leader.ended) void halt(q.leader)
      for (const x of tasks) if (x.state !== "done") {
        if (x.run && !x.run.ended) void halt(x.run)
        // The join is made anew with what main is now. A repair begins again with what it had.
        if (x.merge) remove("task", x.id)
        else save("task", { ...x, state: "waiting", tries: 0, tried: undefined, why: x.brief, run: x.run && over(x.run), parked: x.run ? { thread: x.run.thread, branch: x.run.branch } : undefined, retryRun: undefined, commit: undefined, proved: undefined } as KeptTask)
      }
      move(q, { state: "working", leader: undefined, replanned: undefined, why: undefined, clock: { ...q.clock, again: 1 } }, ...closeWait(q), { what: "resumed" })
      return true
    }
  }
  if (!["planning", "working", "judging"].includes(q.state) || reviewDecision(q, tasks)) return false
  const t = minutesOf(q)
  if (t < HOUR.cut) return false
  const done = tasks.filter(x => x.state === "done" && x.role !== "scout"), open = tasks.filter(x => x.state !== "done" && x.role !== "repair")
  // Everything is written, and it only waits for its turn, is being joined or repaired. To begin again now would only make it later:
  // on 25 December 2026 that sent ten nearly finished quests back to their plan. So it goes on until it is live, however long it waited: the
  // end after a second hour stopped one six seconds into its last repair, and each new start of another one after a single second.
  if (q.clash || q.turn) return false
  // A finished turn still owns its pending Git join or evidence collection, even after a restart.
  if (q.state === "working" && tasks.some(x => x.state === "running" && x.run?.ended && (x.commit || x.proofTarget))) return false
  if (done.length && !open.length) return false
  // An elapsed quest clock cannot establish that a builder has stopped writing.
  if (tasks.some(x => x.state !== "done" && (x.providerRecovery || x.parked?.verifyTerminal || (x.run && !x.run.ended)))) return false
  if (stillWriting(q, tasks)) return false
  if (q.state === "working" && t < HOUR.all && done.length && open.length && q.rest?.quest === undefined && canAutoCut(q)) {
    const items = open.map(x => clean(`${x.title}: ${x.brief}`, x.title.length + x.brief.length + 2))
    const made = applyCut(p, q, { items, moved: [], wait: "" }, done.map(x => x.title))
    if (!made) return false
    for (const x of open) {
      if (x.run && !x.run.ended) void halt(x.run)
      taskWaits.delete(x.id)
      remove("task", x.id)
    }
    closeQuestions(q, "Moved to the next quest.")
    about(fresh(q) ?? q, "cut", `Quest ${q.n} goes live with what is finished. The rest comes right after as quest ${made.n}.`, String(made.n))
    return true
  }
  // A plan that has just come gets the time to be written: on 25 December 2026 one was ended two seconds after it was there.
  const planned = q.events?.findLast(e => e.what === "planned")
  if (q.state === "working" && planned && Date.now() - planned.at < Math.min(HOUR.write, HOUR.all)) return false
  // All parts are together and tested, or being tested: the Angel still gets its minutes. Everything else ends here.
  const last = q.state === "judging" && (q.provedCommit === q.commit || testing.has(q.id)) ? HOUR.all + HOUR.angel / 2 : HOUR.all
  if (t < last) return false
  const held = q.why ?? (q.state === "judging" ? "The Angel or the test was not through." : open.length ? `Not finished: ${open.map(x => x.title).join("; ")}.` : "It was still being repaired.")
  const why = `Not done in time: ${Math.round(t / 60_000)} minutes. ${held}`.slice(0, 1_500)
  const active = reviewOf(q)
  const ended = active && !active.over ? endReview(active, "Not done in time.") : undefined
  if (q.leader && !q.leader.ended) void halt(q.leader)
  if (q.judge && !q.judge.ended) void halt(q.judge)
  for (const run of ended?.busy ?? []) void retireReview(run)
  for (const x of tasks) if (x.state !== "done") {
    if (x.run && !x.run.ended) void halt(x.run)
    taskWaits.delete(x.id)
    save("task", { ...x, state: "stuck", why: "Not done in time.", tried: [...(x.tried ?? []), "Not done in time."], run: x.run && over(x.run) } as KeptTask)
  }
  if (q.clock.again || q.clock.last) {
    const said = q.clock.again ? "Not done in time for the second time." : "Not done in time after it was started again."
    stuck(q, `${said} ${why}`, "plans", { judge: undefined, leader: undefined, ...(ended && { review: ended.review }), help: giveTryBack(q, tasks) })
    return true
  }
  if (q.small) { leaveLane(q, why, lastTryBranch(q)); return true }
  const planAgain = canAutoCut(q)
    ? "Now plan the smallest part that is useful by itself and can be written in 15 minutes."
    : "Plan the remaining work in smaller parallel tasks so it can be written in 15 minutes. Do not drop any part of the wish."
  const next = move(q, {
    state: "planning", leader: undefined, judge: undefined, ...(ended && { review: ended.review }), commit: undefined, provedCommit: undefined, tested: undefined, trying: undefined, tries: 0, round: 1, slow: undefined, why: undefined,
    replanned: `${why} ${planAgain}`, clock: { from: Date.now(), again: 1 },
  }, ...closeWait(q), { what: "step", step: "cut", why })
  if (next) {
    closeQuestions(next, "Not done in time.")
    about(next, "late", `Quest ${q.n} was not done in an hour, so the remaining work is being replanned. What is finished stays.`, String(next.clock?.from))
  }
  return true
}

/** A quest that was cut before scopes were kept gets its own here, before anything of it is tested or goes live. */
export function governScope(q: Kept): Kept {
  const now = fresh(q) ?? q
  if (now.scope || !now.rest?.movedFindings || ["planning", "going", "delivered", "stopped"].includes(now.state)) return now
  const tasks = tasksOf(now), scope = olderScope(now, tasks)
  return scope ? writeQuest(now, scopeChange(now, scope, tasks)) : now
}
