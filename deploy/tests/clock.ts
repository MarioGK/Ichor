/** The hour of a quest: what counts, what does not, and what it says. */
import { clockSay, HOUR, spent, wouldFit } from "../../src/clock.ts"
import type { Happened, Quest } from "../../src/types.ts"

const M = 60_000
const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`) }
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
eq(min(q("delivered", [[42, "delivered"]], { ended: 42 * M }), 500), 42, "it stands when it is live")
eq(min(q("working", [[5, "waits", { cause: "owner" }], [25, "on"]], { clock: { from: 20 * M, again: 1 } }), 30), 5, "a new hour begins anew")
eq(clockSay(q("working", []), 23 * M), "23 of 60 minutes", "in simple words")
eq(clockSay(q("working", []), 75 * M), "75 minutes, over its hour", "over the hour")
eq(clockSay(q("delivered", [], { ended: 38 * M }), 99 * M), "Live after 38 minutes", "when live")
eq([wouldFit(q("working", []), 10 * M), wouldFit(q("working", []), HOUR.add + 1), wouldFit(q("judging", []), M)], [true, false, false], "an addition fits early, and not once it is being tried")
console.log("All clock tests passed.")
