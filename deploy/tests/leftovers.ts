/** Which leftovers become a quest, when, and that no wish of a person waits behind them. */
import { canCut } from "../../src/campaign.ts"
import { collect, isLeftover, leftGoal, leftTitle, makesNone, takenBy } from "../../src/leftovers.ts"
import { compareLine } from "../../src/line.ts"
import { turns } from "../../src/turn.ts"
import type { Finding, Quest } from "../../src/types.ts"

const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`) }
const NOW = 1_800_000_000_000, H = 3_600_000
const f = (text: string, more: Partial<Finding> = {}): Finding => ({ n: 1, text, weight: "later", rounds: [1], open: true, ...more })
const q = (n: number, title: string, more: Partial<Quest> = {}) => ({ n, title, goal: title, state: "delivered" as Quest["state"], at: NOW - 5 * H, ended: NOW - H, findings: [f(`small ${n}`)], ...more }) as Quest
const got = (list: Quest[]) => collect(list, NOW).map(x => [x.q.n, x.found.length])
const A = "src/web/chat.css: the send button is only 37 px high at 1440 px", B = "src/web/map.tsx: long names of cities are cut off beside the river", W = "The raw first-page weight is 1,388,322 B against the 1,259,877 B baseline and 10% allowance"
const one = (n: number, ...texts: string[]) => q(n, `Quest ${n}`, { findings: texts.map((x, i) => f(x, { n: i + 1 })) })

eq(got([one(1, A), one(2, B), q(3, "Clean", { findings: [f("gone", { open: false }), f("must", { weight: "must" })] })]), [[1, 1], [2, 1]], "all that is new goes together")
eq(got([one(1, A), one(2, "At 1440 px the send button of the chat in src/web/chat.css is 37 px high")]), [[1, 1]], "the same matter counts once")
eq(got([one(1, W), q(9, "Keep the first page light", { state: "judging", goal: "The first-page raw weight is 1394687 B against the baseline of 1259877 B, more than the 10% allowance" })]), [], "nor when an open quest has it already")
eq(got([one(1, "deploy/tests/x.ts waits for the wrong text", "The unrelated WebKit phone audit timed out", "docs/ui.md names the old colour")]), [], "tests, measuring and wording make no quest by themselves")
eq(got([one(1, "The real member page shows model pickers, although only the owner may use them. The focused access test misses it.")]), [[1, 1]], "a real fault that names a test is a fault")
const many = one(1, "src/a.ts: chat button overlaps the keyboard bar", "src/b.ts: river colour turns grey after zooming", "src/c.ts: invoice totals round downwards twice", "src/d.ts: microphone stays open behind settings", "src/e.ts: calendar begins weeks with sunday", "src/f.ts: password hint vanishes too quickly").findings!
const big = q(1, "Many", { findings: many }), five = collect([big], NOW)
eq(five[0]!.found.length, 5, "five at most")
const after = takenBy(big, five[0]!.found, 9)
eq([after.laterQuest, after.findings!.filter(x => x.quest === 9).length], [undefined, 5], "the sixth stays on the list")
eq(collect([{ ...big, ...after } as Quest], NOW)[0]!.found.map(x => x.n), [6], "and comes the next time")
eq(takenBy(one(1, A), one(1, A).findings!, 9).laterQuest, 9, "when all are taken its page says so")
const busy = Array.from({ length: 11 }, (_, i) => q(20 + i, `Open ${i}`, { state: "judging", findings: [] }))
eq([got([one(1, A), ...busy]).length, got([one(1, A), ...busy.slice(1)]).length], [0, 1], "none while more than ten are open")
eq(got([one(1, A), q(20, "A wish", { state: "planning", findings: [] })]), [], "none while a wish waits")
eq(got([one(1, A), q(9, "Small things left from quest 7", { at: NOW - H })]), [], "at most one in three hours")
eq(got([one(1, A), q(9, "Small things left from quest 7", { at: NOW - 9 * H, state: "judging" })]), [], "never two at the same time")
const part = q(8, "A lighter first page", { part: { from: "x", goal: 'Small things left from quest 48 ("Cut")' } as Quest["part"] })
eq([isLeftover(part), makesNone(part), canCut(part), canCut({ title: "Small things left from quests 1 and 2" }), canCut({ title: "A big wish" })], [true, true, false, false, true], "what was cut from leftovers is one, and none is cut again")
eq([isLeftover({ title: "Rest of quest 90: Small things left from quest 49" }), isLeftover({ title: "Rest of quest 48: The God cuts a wish" }), makesNone({ title: "Rest of quest 88: Repair what the whole check found after going live" })], [true, false, true], "the rest of a person's wish is a wish")
eq(leftTitle(collect([one(1, A), one(2, B)], NOW)), "Small things left from quests 1 and 2", "its title")
eq(leftGoal(collect([one(1, A)], NOW)).split("\n").slice(0, 2), ['Small things left from quest 1 ("Quest 1"):', `- ${A}`], "with where it was found")
eq(collect([one(1, "After live: three real chats")], NOW), [], "what only shows in use is no work for a quest")
eq([{ n: 1, at: 1, tasks: 1, low: true }, { n: 2, at: 2, tasks: 5 }].sort((a, b) => compareLine(a, b, NOW)).map(x => x.n), [2, 1], "a wish is written first")
eq(turns([{ n: 1, at: 1, round: 3, passed: true, low: true, clash: { files: ["a"] } }, { n: 2, at: 2, round: 1, passed: true, clash: { files: ["a"] } }], NOW), { give: [2], end: [] }, "and has the turn first")
const { applyFindings, readMissingAsked, readRawFindings } = await import("../../src/quests.ts")
eq(readMissingAsked([{ of: 1, what: "Real chats", there: false, live: true, saw: "none yet" }, { of: 2, what: "A button", there: false, saw: "no" }]).map(x => [x.weight, x.text]), [["later", "After live: Real chats (none yet)"], ["must", "Asked for and not there: A button (no)"]], "what needs real use is never a must")
eq(readRawFindings({ findings: [{ text: "Numbers of a week", stops: "live" }, { text: "Broken", stops: "must" }] }).map(x => [x.weight, x.text]), [["later", "After live: Numbers of a week"], ["must", "Broken"]], "nor as a finding")
{
  // Quest 86: the answer said "live", and it was sent back all the same.
  const live = readMissingAsked([{ of: 1, what: "The table of real joins", there: false, live: true, saw: "no key here", was: 0 }])
  const one = applyFindings(undefined, live, 1, new Set(), true)
  eq([one.musts.length, one.findings.map(x => [x.weight, x.open, x.wishes])], [0, [["later", true, [1]]]], "it sends nothing back")
  const must = applyFindings(undefined, readMissingAsked([{ of: 1, what: "The table", there: false, saw: "no", was: 0 }]), 1, new Set(), true)
  const then = applyFindings(must.findings, readMissingAsked([{ of: 1, what: "The table", there: false, live: true, saw: "needs use", was: 1 }]), 2, new Set(), true)
  eq([must.musts.length, then.musts.length, then.findings.map(x => x.weight)], [1, 0, ["later"]], "also when it was a must in the round before")
}
console.log("Leftovers are collected, and wishes go first.")
