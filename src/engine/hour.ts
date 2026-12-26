/** No quest takes longer than an hour: what is finished goes live, the rest becomes the next quest. */
import { nextOrder } from "../campaign.ts"
import { asksOwner, HOUR, ownerTime, spent as minutesOf, stillWriting } from "../clock.ts"
import { giveBack as giveTryBack } from "../tries.ts"
import { makesNone } from "../leftovers.ts"
import * as prompts from "../prompts.ts"
import { olderScope, scopeChange } from "../proof-scope.ts"
import { all, remove, save } from "../store.ts"
import type { Project, Quest } from "../types.ts"
import { reviewDecision } from "../review-only.ts"
import { type Kept, type KeptTask, tasksOf, fresh, hasBegun } from "./kept.ts"
import { writeQuest, move, record, closeWait } from "./record.ts"
import { oneLine, about, stuck } from "./say.ts"
import { halt, over } from "./threads.ts"
import { taskWaits } from "./waits.ts"
import { post } from "./orders.ts"
import { lastTryBranch, leaveLane } from "./lane.ts"
import { testing } from "./together.ts"
import { leaveOver } from "./cut.ts"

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
    title: `Rest of quest ${q.n}: ${q.title}`, hero: q.hero, words: from.words, media: from.media, by: q.by,
    ...(campaign && { campaign }),
    ...(from.part && { part: from.part }),
    goal, after: [q.n],
  })
  // post caps ordinary goals. Keep the full deferred work and original context together.
  const smaller = from.advice?.startsWith(prompts.SMALLER)
  const child = smaller && made.goal !== goal ? save("quest", { ...made, goal }) : made
  const previous = (fresh(q) ?? q).rest
  const what = smaller ? left : left.map(l => oneLine(l).slice(0, 200))
  move(q, { rest: { quest: made.n, what, omitted: previous?.what } })
  return child
}

/** Keeps the hour: replaces nothing, but decides in time what goes live and what comes next. True when it changed the quest. */
export function keepHour(p: Project, q: Kept): boolean {
  if (q.state === "planning" && !q.advice?.startsWith(prompts.SMALLER) && q.clock?.again && !q.clock.last && q.replanned?.startsWith("Not done in time")) {
    const all_ = tasksOf(q) as KeptTask[], parts = all_.filter(x => x.role !== "repair")
    // It was sent back although every part was written. It goes on where it was.
    if (parts.length && parts.every(x => x.state === "done") && parts.some(x => x.role !== "scout")) {
      if (q.leader && !q.leader.ended) void halt(q.leader)
      for (const x of all_) if (x.state !== "done") {
        if (x.run && !x.run.ended) void halt(x.run)
        // The join is made anew with what main is now. A repair begins again with what it had.
        if (x.merge) remove("task", x.id)
        else save("task", { ...x, state: "waiting", tries: 0, tried: undefined, why: x.brief, run: x.run && over(x.run), parked: x.run ? { thread: x.run.thread, branch: x.run.branch } : undefined, retryRun: undefined, commit: undefined, proved: undefined } as KeptTask)
      }
      move(q, { state: "working", leader: undefined, replanned: undefined, why: undefined, clock: { from: q.clock.from, again: 1, ...(q.clock.owner && { owner: q.clock.owner }) } }, ...closeWait(q), { what: "resumed" })
      return true
    }
  }
  if (!q.clock) { move(q, { clock: { from: Date.now() } }); return true }
  const c = ownerTime(q.clock, asksOwner(q))
  if (c) { move(q, { clock: c }); return true }
  if (asksOwner(q)) return false
  const tasks = tasksOf(q) as KeptTask[]
  if (!["planning", "working", "judging"].includes(q.state) || reviewDecision(q, tasks)) return false
  // It has not begun because it waits for the quest that it builds on. There is nothing to cut yet.
  if (q.behind?.length && !hasBegun(q, tasks)) {
    if (!q.clock.held) move(q, { clock: { ...q.clock, held: true } })
    return !q.clock.held
  }
  // Now it can begin, and what Ichor decides by the hour counts from here.
  if (q.clock.held) { move(q, { clock: { from: Date.now(), ...(q.clock.again && { again: q.clock.again }), ...(q.clock.last && { last: true }) } }); return true }
  const t = minutesOf(q)
  if (t < HOUR.cut) return false
  const done = tasks.filter(x => x.state === "done" && x.role !== "scout"), open = tasks.filter(x => x.state !== "done" && x.role !== "repair")
  // Everything is written, and it only waits for its turn, is being joined or repaired. To begin again now would only make it later:
  // on 25 December 2026 that sent ten nearly finished quests back to their plan. So it goes on until it is live, however long it waited: the
  // end after a second hour stopped one six seconds into its last repair, and each new start of another one after a single second.
  if (q.clash || q.turn) return false
  if (done.length && !open.length) return false
  if (stillWriting(q, tasks)) return false
  if (q.state === "working" && t < HOUR.all && done.length && open.length && q.rest?.quest === undefined) {
    for (const x of open) {
      if (x.run && !x.run.ended) void halt(x.run)
      taskWaits.delete(x.id)
      remove("task", x.id)
    }
    if (makesNone(q)) {
      leaveOver(q, open.map(x => `${x.title}: ${x.brief}`))
      record(fresh(q) ?? q, { what: "step", step: "cut", why: `It goes live with what is finished. Left over: ${open.map(x => x.title).join("; ")}` })
      return true
    }
    const made = nextQuest(p, q, open.map(x => `${x.title}: ${x.brief}`), done.map(x => x.title))
    const now = fresh(q) ?? q
    about(now, "cut", `Quest ${q.n} goes live with what is finished. The rest comes right after as quest ${made.n}.`, String(made.n))
    record(now, { what: "step", step: "cut", why: `The rest becomes quest ${made.n}: ${open.map(x => x.title).join("; ")}` })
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
  if (q.leader && !q.leader.ended) void halt(q.leader)
  if (q.judge && !q.judge.ended) void halt(q.judge)
  for (const x of tasks) if (x.state !== "done") {
    if (x.run && !x.run.ended) void halt(x.run)
    taskWaits.delete(x.id)
    save("task", { ...x, state: "stuck", why: "Not done in time.", tried: [...(x.tried ?? []), "Not done in time."], run: x.run && over(x.run) } as KeptTask)
  }
  if (q.clock.again || q.clock.last) {
    const said = q.clock.again ? "Not done in time for the second time." : "Not done in time after it was started again."
    stuck(q, `${said} ${why}`, "plans", { judge: undefined, leader: undefined, help: giveTryBack(q, tasks) })
    return true
  }
  if (q.small) { leaveLane(q, why, lastTryBranch(q)); return true }
  const next = move(q, {
    state: "planning", leader: undefined, judge: undefined, commit: undefined, provedCommit: undefined, tested: undefined, trying: undefined, tries: 0, round: 1, slow: undefined, why: undefined,
    replanned: `${why} Now plan the smallest part that is useful by itself and can be written in 15 minutes.`, clock: { from: Date.now(), again: 1 },
  }, ...closeWait(q), { what: "step", step: "cut", why })
  if (next) about(next, "late", `Quest ${q.n} was not done in an hour, so it starts again smaller. What is finished stays.`, String(next.clock?.from))
  return true
}

/** A quest that was cut before scopes were kept gets its own here, before anything of it is tested or goes live. */
export function governScope(q: Kept): Kept {
  const now = fresh(q) ?? q
  if (now.scope || !now.rest?.movedFindings || ["planning", "going", "delivered", "stopped"].includes(now.state)) return now
  const tasks = tasksOf(now), scope = olderScope(now, tasks)
  return scope ? writeQuest(now, scopeChange(now, scope, tasks)) : now
}
