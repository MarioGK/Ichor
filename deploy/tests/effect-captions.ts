/**
 * Every effect has a plain-language caption with its real context, and every caption stays readable long enough.
 * Keys come from the real catalogue, so a new moment, move or motion cannot be left without words.
 */
import { MOMENT_FACTS, MOTION_FACTS, MOVE_FACTS, type MomentFact, type MotionFact } from "../../src/web/effects/catalogue.ts"
import { questMoments, taskMoments } from "../../src/web/effects/happened.ts"
import { MOMENTS, MOVE_FEELS, type MomentDetail, type MomentName } from "../../src/web/effects/types.ts"
import type { Quest, Task } from "../../src/types.ts"

let checksPassed = 0
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
  checksPassed++
}
function same(actual: unknown, expected: unknown, what: string) {
  need(actual === expected, `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// --- The real catalogue is complete and rejects missing explanations ---
type CatalogueLike = {
  moments: object
  moves: object
  motions: readonly object[]
}
function missingExplanations(c: CatalogueLike): string[] {
  const missing: string[] = []
  for (const [name, raw] of Object.entries(c.moments)) {
    const fact = raw as Partial<MomentFact>
    if (!fact.tells?.trim()) missing.push(`moment ${name}`)
    if (!fact.where?.trim()) missing.push(`moment ${name} where`)
  }
  for (const [name, raw] of Object.entries(c.moves)) {
    const fact = raw as { label?: string; tells?: string }
    if (!fact.label?.trim()) missing.push(`move ${name} label`)
    if (!fact.tells?.trim()) missing.push(`move ${name}`)
  }
  for (const [i, raw] of c.motions.entries()) {
    const fact = raw as Partial<MotionFact>
    const name = fact.look?.trim() || `#${i}`
    if (!fact.look?.trim()) missing.push(`motion ${name} look`)
    if (!fact.label?.trim()) missing.push(`motion ${name} label`)
    if (!fact.tells?.trim()) missing.push(`motion ${name}`)
    if (!fact.where?.trim()) missing.push(`motion ${name} where`)
  }
  return missing
}

const momentKeys = Object.keys(MOMENT_FACTS).sort()
const labelKeys = MOMENTS.map(m => m.name).sort()
need(JSON.stringify(momentKeys) === JSON.stringify(labelKeys), "MOMENT_FACTS and MOMENTS do not name the same moments.")
need(new Set(momentKeys).size === momentKeys.length, "A moment is listed twice.")

const moveKeys = Object.keys(MOVE_FACTS).sort()
const feelKeys = [...MOVE_FEELS].sort()
need(JSON.stringify(moveKeys) === JSON.stringify(feelKeys), "MOVE_FACTS and MOVE_FEELS do not name the same moves.")

const motionLooks = MOTION_FACTS.map(f => f.look)
need(new Set(motionLooks).size === motionLooks.length, "A motion is listed twice.")
need(motionLooks.length > 0 && MOTION_FACTS.some(f => f.once) && MOTION_FACTS.some(f => !f.once), "Both ongoing and one-shot motions must be catalogued.")
need(!missingExplanations({ moments: MOMENT_FACTS, moves: MOVE_FACTS, motions: MOTION_FACTS }).length, "The real catalogue has a missing explanation.")

const brokenMoment = missingExplanations({ moments: { ...MOMENT_FACTS, posted: { ...MOMENT_FACTS.posted, tells: "  " } }, moves: MOVE_FACTS, motions: MOTION_FACTS })
need(brokenMoment.includes("moment posted"), "An empty moment explanation is not rejected.")
const brokenMove = missingExplanations({ moments: MOMENT_FACTS, moves: { ...MOVE_FACTS, press: { ...MOVE_FACTS.press, tells: "" } }, motions: MOTION_FACTS })
need(brokenMove.includes("move press"), "An empty move explanation is not rejected.")
const brokenMotion = missingExplanations({ moments: MOMENT_FACTS, moves: MOVE_FACTS, motions: MOTION_FACTS.map((f, i) => i === 0 ? { ...f, tells: "" } : f) })
need(brokenMotion.includes("motion pulse"), "An empty motion explanation is not rejected.")

const vague = /\b(something|somebody|stuff|etc)\b/i
for (const name of momentKeys) {
  const fact = MOMENT_FACTS[name as MomentName]
  need(fact.tells.trim().length > 0 && !vague.test(fact.tells), `Moment ${name} has vague or empty words.`)
  need(fact.where.trim().length > 0, `Moment ${name} does not say where it plays.`)
}
for (const name of moveKeys) {
  const fact = MOVE_FACTS[name as keyof typeof MOVE_FACTS]
  need(fact.label.trim().length > 0 && fact.tells.trim().length > 0, `Move ${name} has no explanation.`)
  need(!vague.test(fact.tells), `Move ${name} has vague words.`)
}
for (const fact of MOTION_FACTS) {
  need(fact.label.trim().length > 0 && fact.tells.trim().length > 0 && fact.where.trim().length > 0, `Motion ${fact.look} has no explanation.`)
  need(!vague.test(fact.tells), `Motion ${fact.look} has vague words.`)
}

// Check the event on both revisions before loading the new caption formatter.
const questDoc = (n: number, state: string, more: object = {}) => ({
  id: `q${n}`, n, project: "Lantern", title: "Fix the lamp", goal: "g", state, round: 1, at: 1, files: [], events: [], ...more,
}) as unknown as Quest
const asksPlan = questMoments(questDoc(12, "planning"), questDoc(12, "asking", { why: "Plan ready" }), [], "Sable")
same(asksPlan.map(m => m.name).join(), "asks", "plan decision emission")
same(asksPlan[0]!.decision, "plan", "decision for a plan question")
const { captionFor, captionMs, captionParts } = await import("../../src/web/effects/captions.ts")

let unknownRejected = false
try { captionFor({ name: "not_a_moment" as unknown as MomentName }) } catch { unknownRejected = true }
need(unknownRejected, "A moment without a caption is not rejected.")

// --- Concrete wording for every moment, with full context ---
const full: MomentDetail = {
  name: "posted",
  questId: "q12",
  project: "Lantern",
  questN: 12,
  questTitle: "Fix the lamp",
  taskN: 2,
  taskTitle: "Wire the switch",
  leaderId: "l1",
  leaderName: "Sable",
  level: 4,
  count: 1,
  why: "Tests timed out",
  decision: "plan",
  report: false,
}
const expectedFull: Record<MomentName, string> = {
  posted: 'Quest #12 "Fix the lamp" was posted to the board.',
  taken: 'Leader Sable took quest #12 "Fix the lamp".',
  task: 'Part 2 "Wire the switch" finished, so all parts of quest #12 "Fix the lamp" are done.',
  judge: 'The Angel started reviewing quest #12 "Fix the lamp" from Leader Sable.',
  back: 'The Angel sent quest #12 "Fix the lamp" back to Leader Sable for repairs.',
  asks: 'Quest #12 "Fix the lamp" waits for your decision to approve the plan.',
  passed: 'The Angel passed quest #12 "Fix the lamp" from Leader Sable.',
  delivered: "Leader Sable's quest #12 \"Fix the lamp\" was delivered.",
  level: "Leader Sable reached level 4.",
  stuck: 'Quest #12 "Fix the lamp" is stuck. Something went wrong and the quest could not continue.',
  wound: 'The Angel found a problem in quest #12 "Fix the lamp".',
  healed: 'A problem the Angel found in quest #12 "Fix the lamp" was fixed.',
  vein: 'Part 2 "Wire the switch" of quest #12 "Fix the lamp" is done.',
  live: "Leader Sable's quest #12 \"Fix the lamp\" went live.",
  streak: "Leader Sable passed 3 quests in a row on the first try.",
}
for (const name of momentKeys as MomentName[]) {
  const text = captionFor({ ...full, name, count: name === "streak" ? 3 : full.count })
  same(text, expectedFull[name], `caption for ${name}`)
  need(!/\bundefined\b|\bnull\b/.test(text), `${name} leaks an empty field.`)
}

// --- Missing context still reads plainly, with no invented names ---
const expectedMissing: Record<MomentName, string> = {
  posted: "A quest was posted to the board.",
  taken: "A Leader took a quest.",
  task: "All parts of the quest are done.",
  judge: "The Angel started reviewing the work.",
  back: "The Angel sent the work back for repairs.",
  asks: "A quest waits for your decision.",
  passed: "The Angel passed the work.",
  delivered: "A quest was delivered.",
  level: "A Leader leveled up.",
  stuck: "A quest is stuck.",
  wound: "The Angel found a problem.",
  healed: "A problem the Angel found was fixed.",
  vein: "A part is done.",
  live: "A quest went live.",
  streak: "3 quests in a row passed on the first try.",
}
for (const name of momentKeys as MomentName[]) {
  const text = captionFor({ name })
  same(text, expectedMissing[name], `caption for ${name} without context`)
  need(!/\bundefined\b|\bnull\b/.test(text), `${name} without context leaks a field.`)
}

// --- Decisions, reports and safe failure reasons ---
same(captionFor({ ...full, name: "asks", decision: "release" }), 'Quest #12 "Fix the lamp" waits for your decision to go live.', "release decision")
same(captionFor({ ...full, name: "delivered", report: true }), "Leader Sable's quest #12 \"Fix the lamp\" delivered a report.", "report delivery")
same(captionFor({ ...full, name: "live", report: true, count: 1 }), "Leader Sable's quest #12 \"Fix the lamp\" delivered a report.", "report live on its page")
same(captionFor({ name: "delivered", report: true }), "A quest delivered a report.", "report delivery without context")
const liveFailure = captionFor({ ...full, name: "stuck", why: "The live site still runs the old build and does not answer after 30 minutes" })
same(liveFailure, 'Quest #12 "Fix the lamp" is stuck. The work was added, but the live site did not update in time.', "safe live failure reason")
const privateFailure = captionFor({ ...full, name: "stuck", why: "ECONNREFUSED /home/private/token at internal-host:5432" })
need(privateFailure.includes("Something went wrong"), "Unknown failure does not fall back to the safe reason.")
need(!/ECONNREFUSED|private|token|5432|internal-host/.test(privateFailure), "A raw private diagnostic leaked into a caption.")

// --- Long names are collapsed, bounded and marked with an ellipsis ---
const longTitle = "A very long quest title " + "with many extra words ".repeat(20) + "end"
const longPart = "A very long part title " + "with more words ".repeat(20) + "end"
const longName = "LeaderWithAnExtremelyLongUnbrokenName".repeat(3)
for (const name of momentKeys as MomentName[]) {
  const text = captionFor({
    ...full,
    name,
    questTitle: longTitle,
    taskTitle: longPart,
    leaderName: longName,
    why: "A long private failure reason ".repeat(30),
  })
  need(text.length < 320, `${name} with long names is too long (${text.length}).`)
  need(text.includes("…"), `${name} with long names is not elided.`)
  need(!text.includes(longTitle) && !text.includes(longPart) && !text.includes(longName), `${name} did not elide a long name.`)
  need(!/[\n\t]| {2,}/.test(text), `${name} with long names has broken whitespace.`)
}

// --- Plural counts ---
same(captionFor({ ...full, name: "delivered", count: 3 }), "3 quests were delivered.", "plural deliveries")
same(captionFor({ ...full, name: "delivered", count: 2, report: true }), "2 reports were delivered.", "plural report deliveries")
same(captionFor({ ...full, name: "live", count: 2 }), "2 quests went live.", "plural live quests")
same(captionFor({ ...full, name: "wound", count: 3 }), 'The Angel found 3 problems in quest #12 "Fix the lamp".', "plural wounds")
same(captionFor({ ...full, name: "healed", count: 2 }), '2 problems the Angel found in quest #12 "Fix the lamp" were fixed.', "plural healings")
same(captionFor({ ...full, name: "vein", count: 2 }), '2 parts of quest #12 "Fix the lamp" are done.', "plural parts")
same(captionFor({ ...full, name: "vein", count: 2, questN: undefined, questTitle: undefined }), "2 parts are done.", "plural parts without quest context")
same(captionFor({ ...full, name: "streak", count: 5 }), "Leader Sable passed 5 quests in a row on the first try.", "longer streak")

// --- Emission context is enriched without changing when moments fire ---
const f = (n: number, open: boolean, weight = "must") => ({ n, text: "x", weight, rounds: [1], open })
const party = (q: number, n: number, state: string, title: string) => ({ id: `t${q}-${n}`, quest: `q${q}`, n, title, brief: "b", after: [], tries: 0, state }) as unknown as Task

const posted = questMoments(undefined, questDoc(12, "posted"), [], "Sable", undefined, undefined, true)
same(posted.length, 1, "posted emission")
same(captionFor(posted[0]!), 'Quest #12 "Fix the lamp" was posted to the board.', "posted enriched caption")
const taken = questMoments(questDoc(12, "posted"), questDoc(12, "planning", { hero: "l1" }), [], "Sable")
same(taken.length, 1, "taken emission")
need(taken[0]!.leaderId === "l1" && taken[0]!.leaderName === "Sable" && taken[0]!.questTitle === "Fix the lamp", "taken context is incomplete.")
same(captionFor(taken[0]!), 'Leader Sable took quest #12 "Fix the lamp".', "taken enriched caption")

const judged = questMoments(questDoc(12, "working", { hero: "l1" }), questDoc(12, "judging", { hero: "l1" }), [], "Sable")
same(judged.map(m => m.name).join(), "judge", "judge emission")
same(captionFor(judged[0]!), 'The Angel started reviewing quest #12 "Fix the lamp" from Leader Sable.', "judge enriched caption")
const sentBack = questMoments(questDoc(12, "judging", { hero: "l1" }), questDoc(12, "working", { hero: "l1" }), [], "Sable")
same(sentBack.map(m => m.name).join(), "back", "back emission")
same(captionFor(sentBack[0]!), 'The Angel sent quest #12 "Fix the lamp" back to Leader Sable for repairs.', "back enriched caption")
const passed = questMoments(questDoc(12, "judging", { hero: "l1" }), questDoc(12, "pushing", { hero: "l1" }), [], "Sable")
same(passed.map(m => m.name).join(), "passed", "passed emission")
same(captionFor(passed[0]!), 'The Angel passed quest #12 "Fix the lamp" from Leader Sable.', "passed enriched caption")

same(captionFor(asksPlan[0]!), 'Quest #12 "Fix the lamp" waits for your decision to approve the plan.', "plan decision caption")
const asksRelease = questMoments(questDoc(12, "judging"), questDoc(12, "push?"), [], "Sable")
same(asksRelease.map(m => m.name).join(), "passed,asks", "release decision emission")
need(asksRelease[1]!.decision === "release", "a release question is marked as a release decision.")
same(captionFor(asksRelease[1]!), 'Quest #12 "Fix the lamp" waits for your decision to go live.', "release decision caption")

const wound = questMoments(questDoc(12, "judging"), questDoc(12, "judging", { findings: [f(1, true), f(2, true), f(3, true, "later")] }), [])
same(wound.map(m => m.name).join(), "wound", "wound emission")
same(wound[0]!.count ?? 0, 2, "wound count")
const healed = questMoments(questDoc(12, "judging", { findings: [f(1, true), f(2, true)] }), questDoc(12, "judging", { findings: [f(1, false), f(2, true)] }), [])
same(healed.map(m => m.name).join(), "healed", "healed emission")
same(healed[0]!.count ?? 0, 1, "healed count")

const delivered = questMoments(questDoc(12, "pushing", { hero: "l1" }), questDoc(12, "delivered", { hero: "l1", ended: 100 }), [], "Sable")
same(delivered.map(m => m.name).join(), "delivered", "delivered emission")
same(delivered[0]!.report, undefined, "normal delivery is not marked as a report.")
same(captionFor(delivered[0]!), "Leader Sable's quest #12 \"Fix the lamp\" was delivered.", "delivered enriched caption")
const report = questMoments(questDoc(12, "pushing", { hero: "l1" }), questDoc(12, "delivered", { hero: "l1", ended: 100, report: { short: "s", text: "t", suggests: [] } }), [], "Sable")
same(report.map(m => m.name).join(), "delivered", "report delivery emission")
need(report[0]!.report === true, "a report delivery is marked as a report.")
same(captionFor(report[0]!), "Leader Sable's quest #12 \"Fix the lamp\" delivered a report.", "report delivery enriched caption")

const won = (n: number) => questDoc(n, "delivered", { hero: "l1", ended: n * 100, round: 1 })
const streak = questMoments(questDoc(12, "pushing", { hero: "l1" }), questDoc(12, "delivered", { hero: "l1", ended: 300, round: 1 }), [won(1), won(2), won(12)], "Sable")
same(streak.map(m => m.name).join(), "delivered,streak", "streak emission")
same(captionFor(streak[1]!), "Leader Sable passed 3 quests in a row on the first try.", "streak enriched caption")

const part1running = party(12, 1, "running", "Wire the switch")
const part1 = party(12, 1, "done", "Wire the switch")
const part2running = party(12, 2, "running", "Test the lamp")
const part2done = party(12, 2, "done", "Test the lamp")
const vein = taskMoments(part1running, part1, questDoc(12, "working"), [part1, part2running])
same(vein.length, 1, "vein emission")
need(vein[0]!.questTitle === "Fix the lamp" && vein[0]!.taskN === 1 && vein[0]!.taskTitle === "Wire the switch", "vein context is incomplete.")
same(captionFor(vein[0]!), 'Part 1 "Wire the switch" of quest #12 "Fix the lamp" is done.', "vein enriched caption")
const allParts = taskMoments(part2running, part2done, questDoc(12, "working"), [part1, part2done])
same(allParts.length, 1, "all-parts emission")
need(allParts[0]!.name === "task" && allParts[0]!.questTitle === "Fix the lamp" && allParts[0]!.taskTitle === "Test the lamp", "all-parts context is incomplete.")
same(captionFor(allParts[0]!), 'Part 2 "Test the lamp" finished, so all parts of quest #12 "Fix the lamp" are done.', "all-parts enriched caption")
same(taskMoments(part1, part1, questDoc(12, "working"), [part1]).length, 0, "a finished part fires again.")

// --- Reading time: at least 4000 ms, then 3 words per second plus 1000 ms ---
same(captionMs(""), 4000, "empty text reading time")
same(captionMs("one two three four five six seven eight nine"), 4000, "nine words reading time")
same(captionMs("one two three four five six seven eight nine ten"), 4334, "ten words reading time")
same(captionMs("one two three four five six seven eight nine ten eleven twelve"), 5000, "twelve words reading time")
same(captionMs(Array.from({ length: 15 }, () => "word").join(" ")), 6000, "fifteen words reading time")
same(captionMs(Array.from({ length: 30 }, () => "word").join(" ")), 11000, "thirty words reading time")
same(captionMs("one\n\ttwo   three"), 4000, "whitespace is not words")
for (const name of momentKeys as MomentName[]) {
  need(captionMs(captionFor({ ...full, name })) >= 4000, `${name} is given less than the minimum reading time.`)
  need(captionMs(captionFor({ ...full, name })) === captionMs(captionFor({ ...full, name })), `${name} reading time is not stable.`)
}

// --- State headings, caption-only explanations and combined reading time ---
// Findings, rewards and a pass without a captured destination are events only.
const expectedHeadings: Record<MomentName, string | undefined> = {
  posted: "Queued", taken: "Planning", task: "Done", judge: "Angel review", back: "Working",
  asks: "Plan approval requested", delivered: "Delivered", stuck: "Stuck", vein: "Done", live: "Delivered",
  wound: undefined, healed: undefined, level: undefined, streak: undefined, passed: undefined,
}
for (const name of momentKeys as MomentName[]) {
  const detail: MomentDetail = { ...full, name, count: name === "streak" ? 3 : full.count }
  const parts = captionParts(detail)
  same(parts.body, expectedFull[name], `captionParts body preserves captionFor for ${name}`)
  const heading = expectedHeadings[name]
  same(parts.heading, heading, `state heading for ${name}`)
  same(parts.text, heading ? `${heading}: ${parts.body}` : parts.body, `combined text for ${name}`)
  need(captionMs(parts.text) >= captionMs(parts.body), `reading time includes heading for ${name}`)
  need(captionMs(parts.text) >= 4000, `combined reading time meets minimum for ${name}`)
  need(!/\bundefined\b|\bnull\b/.test(parts.text), `captionParts for ${name} leaks an empty field`)
}

same(captionParts({ ...full, name: "passed", stateLabel: "Finishing" }).heading, "Finishing", "pass with a captured destination")

const explicitOnly = captionParts({
  ...full,
  name: "stuck",
  captionOnly: true,
  stateLabel: "Broken",
  stateExplanation: 'Broken: Quest #12 "Fix the lamp" could not run.',
})
same(explicitOnly.heading, "Broken", "captionOnly honors explicit stateLabel")
same(explicitOnly.body, 'Quest #12 "Fix the lamp" could not run.', "captionOnly strips duplicate heading prefix from stateExplanation")
same(explicitOnly.text, 'Broken: Quest #12 "Fix the lamp" could not run.', "captionOnly combines heading and body once")

const identicalOnly = captionParts({
  name: "stuck",
  captionOnly: true,
  stateLabel: "Broken",
  stateExplanation: "Broken",
})
same(identicalOnly.heading, "Broken", "identical captionOnly keeps heading")
same(identicalOnly.body, "", "identical captionOnly drops redundant body")
same(identicalOnly.text, "Broken", "identical captionOnly announces heading once")

const fallbackOnly = captionParts({
  ...full,
  name: "asks",
  decision: "release",
  captionOnly: true,
  why: "Ready to go live",
})
need(!!fallbackOnly.heading, "captionOnly without stateExplanation still has a heading")
same(fallbackOnly.body, 'Quest #12 "Fix the lamp" waits for your decision to go live.', "captionOnly falls back to captionFor when stateExplanation is empty")

const safeOnly = captionParts({
  ...full,
  name: "stuck",
  why: "ECONNREFUSED /home/private/token at internal-host:5432",
})
need(safeOnly.body.includes("Something went wrong"), "captionParts retains safe failure reason")
need(!/ECONNREFUSED|private|token|5432|internal-host/.test(safeOnly.text), "captionParts never leaks raw diagnostics")

const headingWords = "State heading"
const bodyWords = Array.from({ length: 12 }, () => "word").join(" ")
need(
  captionMs(`${headingWords}: ${bodyWords}`) > captionMs(bodyWords),
  "captionMs gives extra reading time for the state heading",
)

console.log(`Effect captions: ${checksPassed} checks passed.`)
