/** The hour of a quest: what counts, what does not, and what it says. */
import { asksOwner, clockSay, HOUR, nextHour, ownerTime, replacedByClock, replacedWhy, spent, stillWriting, wouldFit, type Clock, writeTime } from "../../src/clock.ts"
import type { Happened, Quest, QuestHelpCase, Task } from "../../src/types.ts"

const M = 60_000
const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`) }
eq([writeTime(), writeTime(2), writeTime(9)], [30 * M, 50 * M, 70 * M], "who joins several quests gets more time, but not without end")
const q = (state: Quest["state"], events: [number, Happened["what"], Partial<Happened>?][], more: Partial<Quest> = {}) =>
  ({ at: 0, state, events: events.map(([m, what, x]) => ({ at: m * M, what, ...x })), ...more }) as Quest
const min = (x: Quest, now: number) => spent(x, now * M) / M

eq(min(q("working", []), 30), 30, "everything counts from the posting")
eq(min(q("working", [[5, "waits", { cause: "room" }], [15, "on"]]), 30), 30, "waiting for a place counts")
eq(min(q("working", [[5, "waits", { cause: "limit" }], [25, "on"]]), 30), 30, "waiting for a model counts")
eq(min(q("working", [[5, "waits", { cause: "quest" }], [25, "on"]]), 30), 30, "waiting for another quest counts")
eq(min(q("working", [[5, "waits", { cause: "owner" }], [25, "on"]]), 30), 10, "an answer of the owner stops the clock")
eq(min(q("asking", [[4, "planned"]]), 100), 4, "a plan that needs a yes waits for the owner")
eq(min(q("working", [[4, "planned"], [90, "go"]]), 100), 14, "after the yes it goes on")
eq(min(q("push?", [[40, "passed"]]), 100), 40, "a finished one that waits for the owner")
eq(min(q("pushing", [[40, "passed"], [90, "pushing"]]), 91), 41, "after Go live it goes on")
eq(min(q("paused", [[10, "paused"]]), 100), 10, "a pause stops it")
eq(min(q("working", [[10, "paused"], [50, "resumed"]]), 60), 20, "and it goes on afterwards")
eq(min(q("working", [[10, "paused"], [20, "added"], [50, "resumed"]]), 60), 20, "what is added during a pause does not end it")
eq(min(q("working", [[10, "paused"], [20, "on"], [50, "resumed"]]), 60), 20, "nor what goes on during it")
eq(min(q("delivered", [[42, "delivered"]], { ended: 42 * M }), 500), 42, "it stands when it is live")
eq(min(q("working", [[5, "waits", { cause: "owner" }], [25, "on"]], { clock: { from: 20 * M, again: 1 } }), 30), 5, "a new hour begins anew")
eq(clockSay(q("working", []), 23 * M), "23 of 60 minutes", "in simple words")
eq(clockSay(q("working", []), 75 * M), "75 minutes, over its hour", "over the hour")
eq(clockSay(q("delivered", [], { ended: 38 * M }), 99 * M), "Live after 38 minutes", "when live")
eq([wouldFit(q("working", []), 10 * M), wouldFit(q("working", []), HOUR.add + 1), wouldFit(q("judging", []), M)], [true, false, false], "an addition fits early, and not once it is being tried")

// Open God question stops the clock; answered question stays uncounted; overlaps count once.
eq(min(q("working", [], { clock: { from: 0, owner: [{ from: 15 * M }] } }), 61), 15, "an open question stops the clock")
eq(min(q("working", [], { clock: { from: 0, owner: [{ from: 15 * M, to: 45 * M }] } }), 60), 30, "an answered question stays uncounted")
eq(min(q("working", [[10, "paused"], [30, "resumed"]], { clock: { from: 0, owner: [{ from: 20 * M, to: 40 * M }] } }), 60), 30, "overlap with a pause counts once")
eq(min(q("working", [[10, "paused"], [40, "resumed"]], { clock: { from: 0, owner: [{ from: 15 * M, to: 25 * M }] } }), 60), 30, "question contained inside a pause counts once")
eq(min(q("working", [[5, "waits", { cause: "owner" }], [25, "on"]], { clock: { from: 0, owner: [{ from: 15 * M, to: 35 * M }] } }), 50), 20, "overlap with waits(owner) counts once")
eq(min(q("working", [], { clock: { from: 20 * M, owner: [{ from: 10 * M, to: 30 * M }] } }), 40), 10, "owner interval is cut to [from, now]")
eq(min(q("delivered", [[40, "delivered"]], { ended: 40 * M, clock: { from: 0, owner: [{ from: 25 * M }] } }), 100), 25, "open question ends at quest.ended")

// ownerTime() returns a new Clock only when something changes, and undefined otherwise.
{
  const c0: Clock = { from: 0 }
  eq(ownerTime(c0, false, 5 * M), undefined, "closing with no open interval changes nothing")
  const c1 = ownerTime(c0, true, 10 * M)
  eq(c1, { from: 0, owner: [{ from: 10 * M }] }, "opening appends a new interval")
  eq(c0.owner, undefined, "ownerTime must not mutate the input clock")
  eq(ownerTime(c1!, true, 15 * M), undefined, "opening while already open changes nothing")
  const c2 = ownerTime(c1!, false, 25 * M)
  eq(c2, { from: 0, owner: [{ from: 10 * M, to: 25 * M }] }, "closing sets to on the open interval")
  eq(ownerTime(c2!, false, 30 * M), undefined, "closing while already closed changes nothing")
  const c3 = ownerTime(c2!, true, 40 * M)
  eq(c3, { from: 0, owner: [{ from: 10 * M, to: 25 * M }, { from: 40 * M }] }, "re-opening appends a second interval")
}

// asksOwner() recognises open God questions on non-terminal/non-paused/non-stuck quests.
{
  const hCase: QuestHelpCase = { what: "slow", key: "build:thr-1", step: "build", n: 1, thread: "thr-1", since: 0, line: "slow" }
  const asked = { state: "asked" as const, n: 1, reasons: [], total: 0, question: "Switch model?", case: hCase }
  eq(asksOwner(q("working", [], { help: asked })), true, "working with asked case waits for owner")
  eq(asksOwner(q("planning", [], { help: asked })), true, "planning with asked case waits for owner")
  eq(asksOwner(q("judging", [], { help: asked })), true, "judging with asked case waits for owner")
  eq(asksOwner(q("working", [], { help: { ...asked, state: "looking" } })), false, "looking is not asking the owner")
  eq(asksOwner(q("working", [], { help: { ...asked, case: undefined } })), false, "asked without case is not an open case question")
  for (const st of ["stuck", "paused", "delivered", "stopped"] as const) {
    eq(asksOwner(q(st, [], { help: asked })), false, `${st} does not count as asksOwner`)
  }
}

// replacedWhy() and replacedByClock() match all three clock replacement messages with any number.
eq(replacedWhy("leader"), "The Leader took longer than 15 minutes, so another one plans.", "leader replacement wording")
eq(replacedWhy("task"), "It took longer than 30 minutes, so another one goes on with it.", "task replacement wording")
eq(replacedWhy("judge"), "The Angel took longer than 20 minutes, so another one looks.", "judge replacement wording")
for (const who of ["leader", "task", "judge"] as const) {
  eq(replacedByClock(replacedWhy(who)), true, `replacedByClock recognises ${who}`)
}
eq(replacedByClock("The Leader took longer than 0 minutes, so another one plans."), true, "leader replacement with 0 minutes")
eq(replacedByClock("It took longer than 45 minutes, so another one goes on with it."), true, "task replacement with other minutes")
eq(replacedByClock("The Angel took longer than 1 minutes, so another one looks."), true, "judge replacement with 1 minute")
eq(replacedByClock(undefined), false, "undefined is not a clock replacement")
eq(replacedByClock(""), false, "empty string is not a clock replacement")
eq(replacedByClock("The Leader made no plan: empty"), false, "normal failure is not a clock replacement")

// A quest that is started again has a new hour, and an agent in it has its minutes to write.
eq(nextHour({ from: 0, again: 1, held: true, owner: [{ from: M }] }, 5 * M), { from: 5 * M, again: 1, last: true }, "a new hour keeps again, and drops what was held or asked")
eq(nextHour({ from: 0 }, 5 * M), { from: 5 * M, last: true }, "again is not made up")
eq(nextHour(undefined, 5 * M), { from: 5 * M, last: true }, "also without a clock before")
{
  const now = 200 * M
  const task = (ago: number, more: Partial<Task> = {}) => ({ state: "running", run: { started: now - ago * M }, ...more }) as Task
  const late = (from: number, last = true) => q("working", [], { clock: { from: from * M, ...(last && { last }) } })
  eq(stillWriting(late(130), [task(29)], now), true, "29 minutes of writing")
  eq(stillWriting(late(130), [task(31)], now), false, "31 minutes of writing")
  eq(stillWriting(late(130, false), [task(29)], now), false, "only after it was started again")
  eq(stillWriting(late(79), [task(29)], now), false, "over two hours")
  eq(stillWriting(late(130), [task(1, { state: "waiting" })], now), false, "nothing is running")
  eq(stillWriting(late(130), [task(1, { run: { started: now - M, ended: now } as Task["run"] })], now), false, "its run has ended")
}

console.log("All clock tests passed.")
