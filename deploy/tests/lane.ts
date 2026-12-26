/**
 * Checks for src/lane.ts with made-up quests: the steps and total from wish to live, the aim for small
 * changes, what ran beside, waiting and merge conflicts, and the plain text. No server and no folder.
 */
import { LANE_AIM, laneRow, tellLane, type LaneQuest, type LaneRow } from "../../src/lane.ts"
import type { Happened } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function same(actual: unknown, expected: unknown, what: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const M = 60_000
const T0 = Date.parse("2026-06-01T10:00:00Z")
const min = (n: number) => T0 + n * M

/** A quest posted at `at`, built until `built`, with the Angel until `passed`, live at `live`. */
function events(at: number, built: number, passed: number, live: number): Happened[] {
  return [
    { at: min(at), what: "posted" },
    { at: min(at), what: "begun", n: 1, server: "gamma" },
    { at: min(built), what: "done", n: 1, server: "gamma" },
    { at: min(built), what: "judge", server: "delta" },
    { at: min(passed), what: "passed", server: "delta" },
    { at: min(passed), what: "pushing" },
    { at: min(live), what: "delivered" },
  ]
}

function mkQuest(over: Partial<LaneQuest> & { n: number }): LaneQuest {
  return {
    id: `q${over.n}`,
    project: "p1",
    title: `Quest ${over.n}`,
    goal: `Goal ${over.n}`,
    state: "delivered",
    round: 1,
    at: min(2),
    ended: min(8),
    events: events(2, 5, 7, 8),
    ...over,
  }
}

function row(q: LaneQuest, others: LaneQuest[] = [], wished?: number): LaneRow {
  const r = laneRow(q, [], others, wished)
  need(r, `Q${q.n} gives a row`)
  return r
}

const sum = (r: LaneRow) => r.steps.reduce((a, s) => a + s.minutes, 0)

// 1. Eight minutes, two of them with the God.
{
  const q = mkQuest({ n: 81, small: true, wished: min(0), commit: "0123456789abcdef", shots: [{ id: "s1", what: "The page", by: "builder" }] })
  const r = row(q)
  same(r.total, 8, "total")
  same(r.steps, [
    { name: "With the God", minutes: 2 },
    { name: "Building", minutes: 3 },
    { name: "With the Angel", minutes: 2 },
    { name: "Going live", minutes: 1 },
  ], "steps")
  same(sum(r), r.total, "steps add up")
  same(r.longest, { name: "Building", minutes: 3 }, "longest")
  same([r.small, r.over, r.waited, r.beside, r.clashed, r.pictures, r.posted, r.live], [true, false, 0, [], [], 1, min(2), min(8)], "rest of the row")
  same(tellLane([r], x => `https://example.test/${x.n}`), [
    "Q81 8 min from wish to live: Quest 81",
    "  With the God 2 min",
    "  Building 3 min",
    "  With the Angel 2 min",
    "  Going live 1 min",
    "Longest: Building 3 min",
    "Ran beside: none",
    "Waited for other quests: no",
    "Another quest had to join again right after it: none recorded",
    "Pictures: 1",
    "Commit: 012345678",
    "https://example.test/81",
  ].join("\n"), "text")
}

// 2. Over ten minutes: a small one says so, another one says nothing about the aim.
{
  const long = { wished: min(0), ended: min(12.2), events: events(2, 9, 11, 12.2) }
  const small = row(mkQuest({ n: 82, small: true, ...long }))
  same(small.over, true, "small is over")
  const text = tellLane([small])
  need(text.includes("Q82 12 min 12 s from wish to live: Quest 82"), `seconds: ${text}`)
  need(text.includes(`Over the aim of ${LANE_AIM} minutes by 2 min 12 s`), `says over: ${text}`)
  need(text.includes("Commit: not recorded"), "no commit")
  const big = row(mkQuest({ n: 83, ...long }))
  same([big.small, big.over], [false, undefined], "not small has no aim")
  need(!tellLane([big]).includes("aim"), "no word about the aim")
}

// 3. The wish is unknown, or given as the argument; a wish after the posting counts as the posting.
{
  const q = mkQuest({ n: 84, small: true })
  const r = row(q)
  same([r.wished, r.total, r.over], [undefined, undefined, undefined], "nothing invented")
  need(!r.steps.some(s => s.name === "With the God"), "no step with the God")
  need(tellLane([r]).startsWith("Q84 6 min from posted to live, the time of the wish is not recorded: Quest 84\n"), tellLane([r]))
  const given = row(q, [], min(1))
  same([given.wished, given.total, given.steps[0]], [min(1), 7, { name: "With the God", minutes: 1 }], "wish as argument")
  same(sum(given), given.total, "steps add up with the argument")
  same(row(mkQuest({ n: 84, wished: min(0) }), [], min(1)).total, 8, "the quest's own wish wins")
  const late = row(q, [], min(3))
  same([late.wished, late.total], [min(2), 6], "a late wish counts as posted")
}

// 4. Beside other quests: without waiting, and with waiting. Other projects and earlier quests do not count.
{
  const q = mkQuest({ n: 85 })
  const others = [
    q,
    mkQuest({ n: 80, state: "working", at: min(0), ended: undefined, events: [{ at: min(0), what: "posted" }, { at: min(1), what: "begun", n: 1, server: "gamma" }] }),
    // Open all the time, but paused before Q85 was posted.
    mkQuest({ n: 76, state: "paused", at: min(0), ended: undefined, events: [{ at: min(0), what: "posted" }, { at: min(0), what: "begun", n: 1, server: "gamma" }, { at: min(1), what: "paused" }] }),
    mkQuest({ n: 79, at: min(4), ended: min(20), events: events(4, 10, 15, 20) }),
    mkQuest({ n: 78, at: min(0), ended: min(2) }),
    mkQuest({ n: 77, project: "p2" }),
  ]
  const free = row(q, others)
  same([free.beside, free.waited], [[79, 80], 0], "beside without waiting")
  need(tellLane([free]).includes("Ran beside: Q79, Q80\nWaited for other quests: no"), tellLane([free]))
  const waiting = mkQuest({ n: 86, events: [
    { at: min(2), what: "posted" },
    { at: min(2), what: "waits", cause: "quest" },
    { at: min(4), what: "on" },
    ...events(2, 5, 7, 8).slice(1).map(e => e.what === "begun" ? { ...e, at: min(4) } : e),
  ] })
  const held = row(waiting, others)
  same(held.waited, 2, "waited")
  need(tellLane([held]).includes("Waited for other quests: 2 min\n"), tellLane([held]))
}

// 4b. Only work counts as beside: not a quest that is paused, asks or is stuck all that time.
{
  const q = mkQuest({ n: 94 })
  const open = (n: number, state: LaneQuest["state"], ...more: Happened[]) =>
    mkQuest({ n, state, at: min(0), ended: undefined, events: [{ at: min(0), what: "posted" }, ...more] })
  const begun: Happened = { at: min(0), what: "begun", n: 1, server: "gamma" }
  const others = [
    open(95, "paused", begun, { at: min(1), what: "paused" }),
    open(96, "asking"),
    open(97, "stuck", begun, { at: min(1), what: "stuck" }),
    open(98, "working", begun, { at: min(1), what: "paused" }, { at: min(6), what: "resumed" }),
  ]
  same(row(q, others).beside, [98], "only the quest that worked")
}

// 5. A merge conflict beside it counts only until the next quest of the project went live.
{
  const q = mkQuest({ n: 87 })
  const other = mkQuest({ n: 88, at: min(3), ended: min(20), events: [
    { at: min(3), what: "posted" },
    { at: min(9), what: "back", cause: "merge" },
    { at: min(20), what: "delivered" },
  ] })
  const hit = row(q, [other])
  same(hit.clashed, [88], "clashed")
  need(tellLane([hit]).includes("Another quest had to join again right after it: Q88"), tellLane([hit]))
  const between = mkQuest({ n: 89, at: min(0), ended: min(8.5) })
  same(row(q, [other, between]).clashed, [], "another quest went live in between")
}

// 6. Joining again without new work counts; a first join and a join after new work do not.
{
  const q = mkQuest({ n: 94 })
  const join = (at: number): Happened => ({ at: min(at), what: "step", step: "join" })
  const other = (n: number, ...after: Happened[]) => mkQuest({ n, state: "judging", at: min(3), ended: undefined, events: [{ at: min(3), what: "posted" }, ...after] })
  const again = other(95, join(6), join(9))
  const first = other(96, join(9))
  const worked = other(97, join(6), { at: min(9), what: "done", n: 2 }, join(10))
  same(row(q, [again, first, worked]).clashed, [95], "joined again")
}

// 7. An incomplete history does not claim that nothing was waited for.
{
  const r = row(mkQuest({ n: 98, events: undefined }))
  same(r.waited, undefined, "waiting unknown")
  need(tellLane([r]).includes("Waited for other quests: not recorded\n"), tellLane([r]))
}

// Q117 recorded a failed combined delivery without a wait cause. It cannot prove zero waiting.
{
  const pushing = events(2, 5, 7, 8).slice(0, -1)
  const r = row(mkQuest({ n: 117, events: [
    ...pushing,
    { at: min(7), what: "waits", why: "The finished quests could not be put together:" },
    { at: min(7) + 59_561, what: "on" },
    { at: min(8), what: "delivered" },
  ] }))
  same(r.waited, undefined, "unclassified wait")
  need(tellLane([r]).includes("Other waits 1 min\n"), tellLane([r]))
}

// 8. No row for a stopped or an open quest; the newest comes first; the text for no rows.
{
  same(laneRow(mkQuest({ n: 90, state: "stopped" }), [], []), undefined, "stopped")
  same(laneRow(mkQuest({ n: 91, state: "working", ended: undefined }), [], []), undefined, "open")
  const older = row(mkQuest({ n: 92 }))
  const newer = row(mkQuest({ n: 93, ended: min(70), events: events(2, 5, 7, 70) }))
  const text = tellLane([older, newer])
  need(text.startsWith("Q93 1 h 8 min from posted to live"), `newest first, hours: ${text}`)
  need(text.includes("\n\nQ92 "), "an empty line between quests")
  same(tellLane([]), "No small change is live yet.", "no rows")
}

console.log("lane: all checks passed")
