/**
 * Checks quest 44 plain sentences and quest sigil rules:
 * - leader and replan prompts contain LEADER_CATALOGUE once, the "gets" rule with 90 characters,
 *   and gets + sigil in the JSON shape
 * - judge prompt asks for plain on findings and missing asked, and does not contain LEADER_CATALOGUE
 * - readTasks cuts a long plain to <= 90 characters and omits it when missing or not text
 * - readSigil validates against the catalogue, keeps avoided-pair warnings valid, never throws on non-text,
 *   and drops invalid choices without using suggestions
 * - finding plain merging rules (duplicate, missing wish join, returning finding with/without plain, bare strings)
 */
import * as prompts from "../../src/prompts.ts"
import * as quests from "../../src/quests.ts"
import type { Project, Quest, Task } from "../../src/types.ts"
import { LEADER_CATALOGUE } from "../../src/web/game/sigil/catalogue.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function countOccurrences(haystack: string, needle: string): number {
  let n = 0, pos = 0
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    n++
    pos += needle.length
  }
  return n
}

const project: Project = {
  id: "proj-plain",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
}

const quest: Quest = {
  id: "q-plain",
  n: 44,
  project: project.id,
  title: "Plain sentences and sigil",
  goal: "Give each quest gets, sigil and plain findings.",
  words: ["Keep it plain."],
  state: "planning",
  round: 1,
  at: Date.now(),
}

const task: Task = {
  id: "q-plain-1",
  quest: quest.id,
  n: 1,
  title: "Write feature",
  brief: "Implement feature",
  role: "builder",
  done_means: "bun run check passes",
  after: [],
  state: "done",
  tries: 1,
}

// 1. Leader & replan prompts
const leaderOut = prompts.leader(project, quest, { brief: "You are a Leader.", tavern: "", files: "" })
const replanOut = prompts.replan(project, quest, {
  brief: "You are a Leader.",
  tavern: "",
  files: "",
  questBranch: "ichor/q44",
  done: [],
  failed: [task],
  left: [],
  startAt: 2,
})

for (const [label, text] of [["leader", leaderOut], ["replan", replanOut]] as const) {
  need(countOccurrences(text, LEADER_CATALOGUE) === 1, `${label} prompt must contain LEADER_CATALOGUE exactly once`)
  need(text.includes('"gets":""'), `${label} JSON shape must include "gets":""`)
  need(text.includes('"sigil":{"subject":"","act":"","ground":""}'), `${label} JSON shape must include sigil object`)
  const getsLine = text.split("\n").find(l => l.includes('"gets"') && l.includes("90"))
  need(getsLine, `${label} prompt must have a "gets" rule mentioning 90 characters`)
  need(/plain/i.test(getsLine), `${label} gets rule must mention plain`)
  need(/one plan JSON|no (?:second|2nd) JSON/i.test(text), `${label} prompt must forbid a second JSON block for sigil`)
}

// 2. Judge prompt
const judgeOut = prompts.judge(project, quest, { tasks: [task], files: "" })
need(!judgeOut.includes(LEADER_CATALOGUE), "judge prompt must not contain LEADER_CATALOGUE")
need(judgeOut.includes('"plain":""'), "judge JSON shape must include plain")
const plainRule = judgeOut.split("\n").find(l => l.includes('"plain"') && l.includes("90"))
need(plainRule, "judge prompt must have a plain rule mentioning 90 characters")
need(/findings/i.test(plainRule) && /asked/i.test(plainRule), "judge plain rule must cover findings and asked")
need(/no file|file\/function|function/i.test(plainRule), "judge plain rule must forbid file/function names")

// 3. readTasks plain handling
const longPlain = "The owner can read a very clear plain sentence about what this task changes on the screen without ever seeing a single file name or technical term anywhere in the text."
const tasks = quests.readTasks([
  { n: 1, title: "Long plain", plain: longPlain, brief: "Do work", role: "builder" },
  { n: 2, title: "Missing plain", brief: "Do work", role: "builder" },
  { n: 3, title: "Number plain", plain: 42, brief: "Do work", role: "builder" },
  { n: 4, title: "Array plain", plain: ["not", "text"], brief: "Do work", role: "builder" },
  { n: 5, title: "Object plain", plain: { text: "no" }, brief: "Do work", role: "builder" },
  { n: 6, title: "Whitespace plain", plain: "   \n\t  ", brief: "Do work", role: "builder" },
  { n: 7, title: "Two sentences", plain: "First short sentence. " + "extra ".repeat(30), brief: "Do work", role: "builder" },
], project)

need(tasks.length === 7, `Expected 7 tasks, got ${tasks.length}`)
need(typeof tasks[0]!.plain === "string" && tasks[0]!.plain.length > 0 && tasks[0]!.plain.length <= 90,
  `Long task plain must be cut to <= 90 chars, got ${tasks[0]!.plain?.length}: ${JSON.stringify(tasks[0]!.plain)}`)
for (const idx of [1, 2, 3, 4, 5]) {
  need(!("plain" in tasks[idx]!), `Task ${idx + 1} with missing/non-text plain must not have plain key: ${JSON.stringify(tasks[idx])}`)
}
need(tasks[6]!.plain === "First short sentence.", `Expected sentence-boundary cut, got ${JSON.stringify(tasks[6]!.plain)}`)

// 4. readSigil validation and safety
need(typeof quests.readSigil === "function", "readSigil must be exported from src/quests.ts")
const good = quests.readSigil({ subject: "scroll", act: "forge", ground: "tile", extra: "drop" })
need(good && good.subject === "scroll" && good.act === "forge" && good.ground === "tile" && Object.keys(good).length === 3,
  `Valid sigil must keep only subject/act/ground: ${JSON.stringify(good)}`)

// Avoided pair produces a warning in validateSigilChoice, but is still valid and stored without warning.
const warned = quests.readSigil({ subject: "lens", act: "seek", ground: "tile" })
need(warned && warned.subject === "lens" && warned.act === "seek" && warned.ground === "tile" && Object.keys(warned).length === 3,
  `Avoided-pair sigil must still be valid: ${JSON.stringify(warned)}`)

for (const bad of [
  null,
  undefined,
  "scroll",
  123,
  ["scroll", "forge", "tile"],
  {},
  { subject: "dragon", act: "forge", ground: "tile" },
  { subject: "scroll", act: "dance", ground: "tile" },
  { subject: "scroll", act: "forge", ground: "cloud" },
  { subject: 123, act: "forge", ground: "tile" },
  { subject: "scroll", act: {}, ground: "tile" },
  { subject: "scroll", act: "forge", ground: ["tile"] },
  { subject: "scrll", act: "forge", ground: "tile" }, // near-match suggestion must NOT be used
]) {
  need(quests.readSigil(bad) === undefined, `Invalid sigil must return undefined: ${JSON.stringify(bad)}`)
}

// 5. Findings plain rules
need(typeof quests.readRawFindings === "function" && typeof quests.readMissingAsked === "function" && typeof quests.applyFindings === "function",
  "Finding helpers must be exported from src/quests.ts")

{
  // Duplicate finding keeps first plain that is there; bare strings & problems get no plain.
  const raw = quests.readRawFindings({
    findings: [
      { text: "Bug A in foo.ts", plain: "First plain for A.", stops: "must", was: 0 },
      { text: "Bug A in foo.ts", plain: "Second plain ignored.", stops: "must", was: 0 },
      { text: "Bug B in bar.ts", stops: "must", was: 0 },
      { text: "Bug B in bar.ts", plain: "Filled from second copy.", stops: "must", was: 0 },
      "Bare string bug",
    ],
    problems: ["Problem entry without plain"],
  })
  const r1 = quests.applyFindings(undefined, raw, 1, new Set(), true)
  const fA = r1.findings.find(f => f.text === "Bug A in foo.ts")!
  const fB = r1.findings.find(f => f.text === "Bug B in bar.ts")!
  const fBare = r1.findings.find(f => f.text === "Bare string bug")!
  const fProb = r1.findings.find(f => f.text === "Problem entry without plain")!
  need(fA.plain === "First plain for A.", `Duplicate must keep first plain: ${JSON.stringify(fA)}`)
  need(fB.plain === "Filled from second copy.", `Duplicate must keep first plain that is there: ${JSON.stringify(fB)}`)
  need(!("plain" in fBare) && !("plain" in fProb), `Bare string and problems must have no plain: ${JSON.stringify([fBare, fProb])}`)

  // Missing wish joined with same-round finding fills plain only when finding has none.
  const rawJoin = [
    ...quests.readRawFindings({
      findings: [
        { text: "Export button missing on page", plain: "Finding plain wins.", stops: "must", was: 0 },
        { text: "Dark mode switch broken on settings", stops: "must", was: 0 },
      ],
    }),
    ...quests.readMissingAsked([
      { of: 1, what: "Export button", there: false, saw: "Export button missing on page", was: 0, plain: "Wish plain ignored." },
      { of: 2, what: "Dark mode switch", there: false, saw: "Dark mode switch broken on settings", was: 0, plain: "Dark mode switch does not work." },
    ]),
  ]
  const rJoin = quests.applyFindings(undefined, rawJoin, 1, new Set(), true)
  need(rJoin.findings.length === 2, `Expected 2 joined findings, got ${rJoin.findings.length}`)
  need(rJoin.findings[0]!.plain === "Finding plain wins.", `Joined wish must not overwrite finding plain: ${JSON.stringify(rJoin.findings[0])}`)
  need(rJoin.findings[1]!.plain === "Dark mode switch does not work.", `Joined wish must fill missing finding plain: ${JSON.stringify(rJoin.findings[1])}`)

  // Returning earlier finding:
  // - new plain replaces old plain
  // - missing plain keeps old plain ONLY if text is the same (normFinding)
  // - missing plain with changed text removes old plain
  const r2 = quests.applyFindings(r1.findings, [
    { text: "Bug A in foo.ts", plain: "Updated plain for A.", weight: "must", was: fA.n },
    { text: "  bug b   in bar.ts ", weight: "must", was: fB.n },
  ], 2, new Set(), true)
  const fA2 = r2.findings.find(f => f.n === fA.n)!
  const fB2 = r2.findings.find(f => f.n === fB.n)!
  need(fA2.plain === "Updated plain for A.", `New plain must replace old plain: ${JSON.stringify(fA2)}`)
  need(fB2.plain === "Filled from second copy.", `Same text without plain must keep old plain: ${JSON.stringify(fB2)}`)

  const r3 = quests.applyFindings(r2.findings, [
    { text: "Different fault text in bar.ts", weight: "must", was: fB.n },
  ], 3, new Set(), true)
  const fB3 = r3.findings.find(f => f.n === fB.n)!
  need(!("plain" in fB3), `Different text without plain must remove old plain: ${JSON.stringify(fB3)}`)
}

console.log("All plain-words checks passed.")
