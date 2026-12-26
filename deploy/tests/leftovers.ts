/** Which leftovers become a quest, when, and that no wish of a person waits behind them. */
import { collect, isLeftover, leftGoal, leftTitle, makesNone } from "../../src/leftovers.ts"
import { compareLine } from "../../src/line.ts"
import { turns } from "../../src/turn.ts"
import type { Finding, Quest } from "../../src/types.ts"

const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`) }
const NOW = 1_800_000_000_000, H = 3_600_000
const f = (text: string, more: Partial<Finding> = {}): Finding => ({ n: 1, text, weight: "later", rounds: [1], open: true, ...more })
const q = (n: number, title: string, more: Partial<Quest> = {}) => ({ n, title, state: "delivered" as Quest["state"], at: NOW - 5 * H, ended: NOW - H, findings: [f(`small ${n}`)], ...more }) as Quest
const nums = (list: Quest[]) => collect(list, NOW).map(x => x.n)

eq(nums([q(1, "Dark"), q(2, "Light"), q(3, "Still open", { state: "judging" }), q(4, "Clean", { findings: [f("gone", { open: false }), f("must", { weight: "must" })] })]), [1, 2], "all that is new goes together")
eq(nums([q(1, "Dark", { laterQuest: 9 })]), [], "never twice")
eq(nums([q(1, "Dark"), q(9, "Small things left from quest 7", { at: NOW - H })]), [], "at most one in three hours")
eq(nums([q(1, "Dark"), q(9, "Small things left from quest 7", { at: NOW - 9 * H, state: "working" })]), [], "never two at the same time")
eq(nums([q(1, "Dark"), q(9, "Small things left from quest 7", { at: NOW - 4 * H })]), [1], "what such a quest leaves over makes no other one")
eq(nums([q(1, "Dark", { findings: [f("After live: three real chats")] })]), [], "what only shows in use is no work for a quest")
eq(nums([q(8, "Repair what the whole check found after going live")]), [], "nor does a repair of Ichor itself")
eq(nums([q(1, "Many", { findings: Array.from({ length: 9 }, (_, i) => f(`a${i}`)) }), q(2, "More", { findings: Array.from({ length: 5 }, (_, i) => f(`b${i}`)) })]), [1], "it still fits into an hour")
eq([isLeftover({ title: "Rest of quest 90: Small things left from quest 49" }), isLeftover({ title: "Rest of quest 48: The God cuts a wish" }), makesNone({ title: "Rest of quest 88: Repair what the whole check found after going live" })], [true, false, true], "the rest of a person's wish is a wish")
eq(leftTitle([{ n: 49 }]), "Small things left from quest 49", "one")
eq(leftTitle([{ n: 49 }, { n: 59 }, { n: 65 }]), "Small things left from quests 49, 59, and 65", "several")
eq(leftGoal([q(1, "Dark"), q(2, "Light")]), 'Small things left from quest 1 ("Dark"):\n- small 1\n\nSmall things left from quest 2 ("Light"):\n- small 2', "each with where it was found")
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
