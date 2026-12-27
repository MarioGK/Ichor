import assert from "node:assert/strict"
import type { Happened } from "../../src/types.ts"
import type { Cause } from "../eta-intervals.ts"

assert.ok(await Bun.file(new URL("../eta-intervals.ts", import.meta.url)).exists(), "ETA audit must provide elapsed interval attribution")
const { intervals } = await import("../eta-intervals.ts")

const epoch = 1_780_000_000_000
function event(ms: number, what: Happened["what"], fields: Partial<Happened> = {}): Happened {
  return { at: epoch + ms, what, ...fields }
}

function fixture(name: string, events: Happened[], start: number, end: number, expected: [number, Cause][]) {
  const from = epoch + start, to = epoch + end
  const original = structuredClone(events)
  const actual = intervals(events, from, to)
  let cursor = from
  assert.deepEqual(actual, expected.map(([until, cause]) => {
    const a = cursor
    cursor = epoch + until
    assert.ok(cursor > a, name)
    return { from: a, to: cursor, cause }
  }), name)
  assert.equal(actual.reduce((sum, span) => sum + span.to - span.from, 0), to - from, name)
  assert.deepEqual(intervals(events, from, to), actual, name)
  assert.deepEqual(events, original, name)
}

const one = { n: 1 }, two = { n: 2 }
fixture("nested questions block only their own builder, global pause suspends both", [
  event(1, "begun", one), event(2, "begun", two),
  event(3, "asks", one), event(5, "asks", two), event(6, "answered", one),
  event(7, "paused"), event(9, "resumed"), event(10, "done", one),
  event(12, "answered", two), event(18, "done", two),
], 4, 14, [[5, "work"], [6, "owner"], [7, "work"], [9, "owner"], [10, "work"], [12, "owner"], [14, "work"]])

fixture("wait replacement, identity and explicit capacity evidence", [
  event(0, "waits", { cause: "git" }), event(3, "waits", { cause: "room" }),
  event(4, "begun", one), event(5, "waits", { ...two, cause: "quest" }),
  event(6, "done", one), event(7, "on", one), event(9, "on", two),
  event(10, "on"), event(12, "waits", { cause: "limit" }), event(14, "on"),
], 0, 14, [[3, "unknown"], [4, "capacity"], [6, "work"], [9, "dependency"], [10, "capacity"], [12, "unknown"], [14, "capacity"]])

fixture("ordinary work wins over retries and checks, retry gaps unassigned", [
  event(0, "begun", one), event(2, "again", one), event(4, "begun", one),
  event(5, "begun", two), event(6, "lost", one), event(7, "begun", one),
  event(8, "check", two), event(10, "done", one), event(11, "done", two),
], 0, 11, [[2, "work"], [4, "unknown"], [5, "retry"], [8, "work"], [10, "retry"], [11, "check"]])

fixture("proof, Angel return, repair, release and terminal boundary", [
  event(1, "step", { step: "test" }), event(3, "step", { step: "start" }),
  event(4, "judge", one), event(6, "back", one), event(7, "begun", two),
  event(9, "done", two), event(9, "judge", two), event(11, "passed", two),
  event(11, "pushing"), event(15, "delivered"), event(16, "begun", one),
], 1, 17, [[3, "check"], [4, "unknown"], [6, "angel"], [7, "unknown"], [9, "retry"], [11, "angel"], [15, "deployment"], [17, "unknown"]])

fixture("unsorted history preserves batch order and pre-window state", [
  event(8, "stopped"), event(0, "leader"), event(2, "planned"), event(5, "go"),
  event(5, "begun", one), event(6, "done", one), event(6, "waits", { cause: "owner" }),
], 1, 10, [[2, "work"], [5, "owner"], [6, "work"], [8, "owner"], [10, "unknown"]])

fixture("unmatched ends and truncated starts", [
  event(2, "answered", one), event(3, "on"), event(5, "done", one),
  event(6, "begun", two), event(7, "waits", { cause: "room" }),
], 0, 30, [[30, "unknown"]])
fixture("role-specific answers and missing task end before review", [
  event(0, "check", one), event(1, "asks", { ...one, who: "check" }),
  event(2, "answered", { ...one, who: "task" }), event(3, "answered", { ...one, who: "check" }),
  event(4, "done", one), event(4, "begun", two), event(6, "judge"), event(8, "passed"),
], 0, 8, [[1, "check"], [3, "owner"], [4, "check"], [6, "unknown"], [8, "angel"]])
fixture("no history", [], 0, 1, [[1, "unknown"]])
fixture("empty window", [], 3, 3, [])
console.log("ETA intervals cover each window exactly once")
