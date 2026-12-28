/**
 * Unit tests for src/campaign.ts, wishesOf() on cut parts, prompt differences for cut vs normal quests,
 * and add() lowering part.words when the 30-word cap drops older whole-wish words.
 */
import {
  campaignContext,
  canCut,
  distinctFiles,
  FILES_MOST,
  hasSplit,
  nextOrder,
  orderShifts,
  PARTS_MOST,
  readSplit,
  SPLIT_GOAL_MAX,
  SPLIT_MAX,
  SPLIT_MIN,
  splitChatMessage,
  splitLimit,
  tooBig,
} from "../../src/campaign.ts"
import * as prompts from "../../src/prompts.ts"
import * as quests from "../../src/quests.ts"
import * as store from "../../src/store.ts"
import type { Project, Quest, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// 1. Limits & tooBig
need(PARTS_MOST === 4 && FILES_MOST === 15, `Unexpected limits: PARTS_MOST=${PARTS_MOST}, FILES_MOST=${FILES_MOST}`)
need(SPLIT_MIN === 2 && SPLIT_MAX === 5 && SPLIT_GOAL_MAX === 8_000, "Unexpected split limits")

const mkFiles = (n: number, prefix = "src/f") => Array.from({ length: n }, (_, i) => `${prefix}${i}.ts`)

need(tooBig([{ files: mkFiles(15) }]) === undefined, "1 task and 15 files must not be tooBig")
need(tooBig([{ files: ["a.ts"] }, { files: ["b.ts"] }, { files: ["c.ts"] }]) === undefined, "3 tasks and 3 files must not be tooBig")

const dupFiles = [
  { files: ["./src/a.ts", "src/a.ts", "src\\a.ts", "src/a.ts/", ...mkFiles(14)] },
  { files: ["src/a.ts", ...mkFiles(14)] },
]
need(distinctFiles(dupFiles).length === 15, `Expected 15 distinct files, got ${distinctFiles(dupFiles).length}`)
need(tooBig(dupFiles) === undefined, "Duplicate paths across tasks must count as 15 distinct files, not >15")

need(!tooBig(mkFiles(4).map(file => ({ files: [file] }))), "Four tasks can share one plan and Angel")
const bigTasks = tooBig(mkFiles(5).map(file => ({ files: [file] })))
need(bigTasks && bigTasks.tasks === 5 && bigTasks.reasons.length === 1 && bigTasks.reasons[0]!.includes("5 tasks"),
  `Expected 5 tasks to be tooBig: ${JSON.stringify(bigTasks)}`)

const bigFiles = tooBig([{ files: mkFiles(16) }])
need(bigFiles && bigFiles.files === 16 && bigFiles.reasons.length === 1 && bigFiles.reasons[0]!.includes("16 different files"),
  `Expected 16 files to be tooBig: ${JSON.stringify(bigFiles)}`)

const bigBoth = tooBig([
  { files: mkFiles(6, "a/") },
  { files: mkFiles(6, "b/") },
  { files: mkFiles(6, "c/") },
  { files: mkFiles(1, "d/") },
  { files: mkFiles(1, "e/") },
])
need(bigBoth && bigBoth.tasks === 5 && bigBoth.files === 20 && bigBoth.reasons.length === 2,
  `Expected both task and file reasons: ${JSON.stringify(bigBoth)}`)

// 2. canCut
need(!canCut({ words: ["One quest: save and undo"] }), "Leader must respect the owner's single quest request")
for (const words of ["Don't split", "Don’t split", "Do not\nsplit", "One  quest:", "Single\tquest:"]) {
  need(!canCut({ words: [words + " the export and import changes"] }), `Leader must respect “${words}”`)
}
need(!canCut({ words: ["Não divida a tarefa"] }), "Do not split also applies to the Leader in Portuguese")
need(!canCut({ words: ["Nao divida a tarefa"] }), "Unaccented Portuguese must keep the wish together too")
for (const words of [
  "Uma quest por favor",
  "Uma única quest por enquanto: exportar e importar",
  "Quero apenas uma quest por causa do prazo",
  "Keep this in one quest per our agreement",
]) {
  need(!canCut({ words: [words] }), `“${words}” still asks for one quest`)
}
for (const words of ["One quest per topic: export and import", "One quest for each of export and import", "Uma quest por recurso: exportar e importar"]) {
  need(canCut({ words: [words] }), `“${words}” requests separate quests`)
}
need(!canCut({ words: ["Build export and import", "Don’t split"] }), "A later constraint must keep both changes together")
need(canCut({}), "Fresh quest must allow cutting")
need(canCut({ part: undefined, replanned: undefined }, 0), "Fresh quest in a God campaign must allow cutting")
need(!canCut({ part: { from: "q1", goal: "whole", words: 1 } }), "A part must never be cut again")
need(!canCut({ replanned: "try 1 failed" }), "A replanned quest must not allow cutting")
need(!canCut({}, 1), "A quest with done tasks must not allow cutting")

need(splitLimit("q1", [{}, {}, {}, {}]) === 1, "A campaign with five quests has no more room")
need(splitLimit("q1", [{}, {}, {}, { part: { from: "q1", goal: "whole", words: 1 } }]) === 2, "A restart reuses an existing part")
need(!readSplit({split: [1,2,3].map(n => ({n, title: "Part " + n, goal: "Goal " + n, after: []}))}, "Campaign", 2).ok, "A Leader cannot multiply an existing campaign beyond five")

// 3. hasSplit & readSplit
need(!hasSplit(undefined) && !hasSplit({ tasks: [{ n: 1 }] }), "Normal plan must not be detected as split")
need(!hasSplit({ split: [], tasks: [{ n: 1 }] }), "Empty split alongside tasks must be treated as normal plan")
need(hasSplit({ split: [] }) && hasSplit({ split: "bad" }) && hasSplit({ split: [{ n: 1 }] }),
  "Split-only answers must be detected for validation")

const goodSplit = readSplit({
  campaign: "  Cut   Name  ",
  split: [
    { n: 1, title: "Part 1", goal: "First goal.", after: [1, 2, 99, -1] },
    { n: 2, title: "Part 2", goal: "Second goal.", after: [1, 2, 3, "bad"] },
    { n: 3, title: "Part 3", goal: "Third goal with secret sk-ant-1234567890abcdef123456.", after: ["1", 2, 2, 3] },
  ],
}, "Fallback")
need(goodSplit.ok, `Valid split must pass: ${JSON.stringify(goodSplit)}`)
need(goodSplit.split.campaign === "Cut Name", `Unexpected campaign name: ${goodSplit.split.campaign}`)
need(goodSplit.split.parts.length === 3, "Expected 3 parts")
need(JSON.stringify(goodSplit.split.parts[0]!.after) === "[]", `Part 1 must drop self/forward after: ${JSON.stringify(goodSplit.split.parts[0]!.after)}`)
need(JSON.stringify(goodSplit.split.parts[1]!.after) === "[1]", `Part 2 must keep only earlier n: ${JSON.stringify(goodSplit.split.parts[1]!.after)}`)
need(JSON.stringify(goodSplit.split.parts[2]!.after) === "[1,2]", `Part 3 must dedupe and sort earlier after: ${JSON.stringify(goodSplit.split.parts[2]!.after)}`)
need(!goodSplit.split.parts[2]!.goal.includes("sk-ant-1234567890"), "readSplit must hide secrets in goal")

const fallbackSplit = readSplit({
  split: [
    { n: 1, title: "A", goal: "Goal A" },
    { n: 2, title: "B", goal: "Goal B" },
  ],
}, "Original Title")
need(fallbackSplit.ok && fallbackSplit.split.campaign === "Original Title", "Empty campaign must use fallback name")

const tooFew = readSplit({ campaign: "X", split: [{ n: 1, title: "Only one", goal: "One goal" }] })
need(!tooFew.ok && tooFew.problems.some(p => p.includes("1 part") && p.includes("2 to 5")), `Too few must fail: ${JSON.stringify(tooFew)}`)

const tooMany = readSplit({
  campaign: "X",
  split: Array.from({ length: 6 }, (_, i) => ({ n: i + 1, title: `P${i + 1}`, goal: `G${i + 1}` })),
})
need(!tooMany.ok && tooMany.problems.some(p => p.includes("6 parts") && p.includes("2 to 5")), `Too many must fail: ${JSON.stringify(tooMany)}`)

const missingFields = readSplit({
  campaign: "X",
  split: [
    { n: 1, title: "", goal: "Has goal" },
    { n: 2, title: "Has title", goal: "   " },
  ],
})
need(!missingFields.ok
  && missingFields.problems.some(p => p.includes("part 1") && p.includes("missing title"))
  && missingFields.problems.some(p => p.includes("part 2") && p.includes("missing goal")),
  `Missing title/goal must fail with exact reasons: ${JSON.stringify(missingFields)}`)

const overGoal = readSplit({
  campaign: "X",
  split: [
    { n: 1, title: "A", goal: "a".repeat(8_001) },
    { n: 2, title: "B", goal: "ok" },
  ],
})
need(!overGoal.ok && overGoal.problems.some(p => p.includes("part 1, goal") && p.includes("8,001") && p.includes("8,000")),
  `Goal over 8,000 chars must fail with exact count: ${JSON.stringify(overGoal)}`)

// 4. nextOrder & orderShifts (including crash-recovery idempotency)
const campQuests: Pick<Quest, "id" | "campaign" | "part">[] = [
  { id: "q1", campaign: { id: "c1", name: "Camp", order: 1 } },
  { id: "q2", campaign: { id: "c1", name: "Camp", order: 2 } },
  { id: "q3", campaign: { id: "c1", name: "Camp", order: 3 } },
  { id: "q4", campaign: { id: "c1", name: "Camp", order: 4 } },
  { id: "qOther", campaign: { id: "c2", name: "Other", order: 9 } },
]
need(nextOrder(campQuests, "c1") === 5, `Expected nextOrder 5, got ${nextOrder(campQuests, "c1")}`)
need(nextOrder(campQuests, "c-empty") === 1, "Empty campaign nextOrder must be 1")

const shifts1 = orderShifts(campQuests, "c1", 2, 3, "q2")
need(JSON.stringify(shifts1) === JSON.stringify([{ id: "q3", order: 5 }, { id: "q4", order: 6 }]),
  `Expected q3->5, q4->6, got ${JSON.stringify(shifts1)}`)

// After shifting q3/q4 and creating one sibling q5 (order 3, part.from = q2), a restart must shift nothing!
const midCrash: Pick<Quest, "id" | "campaign" | "part">[] = [
  { id: "q1", campaign: { id: "c1", name: "Camp", order: 1 } },
  { id: "q2", campaign: { id: "c1", name: "Camp", order: 2 } },
  { id: "q5", campaign: { id: "c1", name: "Camp", order: 3 }, part: { from: "q2", goal: "g", words: 0 } },
  { id: "q3", campaign: { id: "c1", name: "Camp", order: 5 } },
  { id: "q4", campaign: { id: "c1", name: "Camp", order: 6 } },
]
need(orderShifts(midCrash, "c1", 2, 3, "q2").length === 0, "Restart mid-cut must not shift later orders a second time")

// 5. wishesOf & prompts (part vs non-part)
const proj: Project = {
  id: "p-camp",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
}
const plainQuest: Quest = {
  id: "q-plain",
  n: 10,
  project: proj.id,
  title: "Normal quest",
  goal: "Normal goal",
  words: ["First word", "Second word"],
  state: "planning",
  round: 1,
  at: Date.now(),
}
need(
  JSON.stringify(prompts.wishesOf(plainQuest)) === JSON.stringify([
    { n: 1, text: "Normal goal" },
    { n: 2, text: "First word" },
    { n: 3, text: "Second word" },
  ]),
  "wishesOf on normal quest must keep goal + all words",
)

const partQuest: Quest = {
  id: "q-part-1",
  n: 11,
  project: proj.id,
  campaign: { id: "c-split", name: "Big Split", order: 1 },
  title: "Part One",
  goal: "Do only part one.",
  words: ["Whole wish 1", "Whole wish 2", "Added for part one"],
  part: { from: "q-part-1", goal: "Do the entire big wish.", words: 2 },
  state: "planning",
  round: 1,
  at: Date.now(),
}
const siblingDone: Quest = {
  ...plainQuest,
  id: "q-part-2",
  n: 12,
  campaign: { id: "c-split", name: "Big Split", order: 2 },
  title: "Part Two",
  state: "delivered",
}
const siblingStopped: Quest = {
  ...plainQuest,
  id: "q-part-3",
  n: 13,
  campaign: { id: "c-split", name: "Big Split", order: 3 },
  title: "Part Three",
  state: "stopped",
}
const siblingJudging: Quest = {
  ...plainQuest,
  id: "q-part-4",
  n: 14,
  campaign: { id: "c-split", name: "Big Split", order: 4 },
  title: "Part Four",
  state: "judging",
}
const siblings = [siblingDone, siblingStopped, siblingJudging]

need(
  JSON.stringify(prompts.wishesOf(partQuest)) === JSON.stringify([
    { n: 1, text: "Do only part one." },
    { n: 2, text: "Added for part one" },
  ]),
  `wishesOf of a part must give only its goal and words after part.words: ${JSON.stringify(prompts.wishesOf(partQuest))}`,
)
need(
  JSON.stringify(prompts.wishesOf({ ...partQuest, words: ["Whole wish 1", "Whole wish 2"] })) === JSON.stringify([
    { n: 1, text: "Do only part one." },
  ]),
  "wishesOf of a part with no later words must contain only its own goal",
)

need(campaignContext(plainQuest, siblings) === undefined, "campaignContext must return undefined without q.part")

const task: Task = {
  id: "t1", quest: partQuest.id, n: 1, title: "Build", brief: "Do it", role: "builder",
  done_means: "ok", after: [], state: "waiting", tries: 0,
}

const plainLeader = prompts.leader(proj, plainQuest, { brief: "Leader", tavern: "", files: "" })
const plainReplan = prompts.replan(proj, plainQuest, { brief: "Leader", tavern: "", files: "", questBranch: "ichor/q10", done: [], failed: [], left: [], startAt: 1 })
need(plainLeader.includes('"split":[') && plainLeader.includes("up to 4 tasks") && plainLeader.includes('never as "quest 1"'),
  `Normal leader prompt must include cut rule:\n${plainLeader}`)
for (const text of [prompts.GOD_RULES, prompts.CUT_FORM, plainLeader]) {
  need(text.includes("smallest useful result first"), "Both the God and the Leader must prioritize the smallest useful result first")
}
need(plainLeader.includes("even below the size limits"), "Separate outcomes must not be bundled just because the plan is small")
need(prompts.leader(proj, plainQuest, { brief: "", tavern: "", files: "", maxParts: 2 }).includes("exactly 2"),
  "Give the Leader only the remaining campaign capacity")
for (const text of [plainLeader, plainReplan]) {
  need(text.includes('one builder per independent change') && text.includes('"after":[]'), "Parallel builder ownership also applies on retries")
}
need(!plainReplan.includes('"split":['), "replan prompt must NEVER include cut rule")

const partLeader = prompts.leader(proj, partQuest, { brief: "Leader", tavern: "", files: "", siblings })
const partReplan = prompts.replan(proj, partQuest, { brief: "Leader", tavern: "", files: "", questBranch: "ichor/q11", done: [], failed: [], left: [], startAt: 1, siblings })
const partParty = prompts.party(proj, partQuest, task, { base: "origin/ichor/q11", branch: "ichor/q11-1", before: [], files: "", siblings })
const partJudge = prompts.judge(proj, partQuest, { tasks: [task], files: "", siblings })

need(!partLeader.includes('"split":['), "Leader prompt of a part must NOT include cut rule")
need(partLeader.includes("Do the entire big wish."), "Leader prompt of a part must show part.goal")
need(!partParty.includes("Do the entire big wish.") && !partJudge.includes("Do the entire big wish."),
  "party and judge prompts need not repeat part.goal")

for (const [name, text] of [["leader", partLeader], ["replan", partReplan], ["party", partParty], ["judge", partJudge]] as const) {
  need(text.includes("these words speak about the whole wish; this quest does only its own goal"),
    `${name} prompt must show whole-wish heading:\n${text}`)
  need(text.includes("Whole wish 1") && text.includes("Whole wish 2"), `${name} prompt must include older whole-wish words`)
  need(text.includes("Quest 12: Part Two (delivered)"), `${name} prompt must list delivered sibling`)
  need(text.includes("Quest 13: Part Three (stopped — its work is not there)"), `${name} prompt must warn about stopped sibling`)
  need(text.includes("Quest 14: Part Four (with the Angel)"), `${name} prompt must say Angel, never judge, for judging sibling`)
}
const judgeWishesSection = partJudge.split("Wishes (each counts):")[1]?.split("\n\n")[0] ?? ""
need(judgeWishesSection.includes("1. Do only part one.") && judgeWishesSection.includes("2. Added for part one") && !judgeWishesSection.includes("Whole wish 1"),
  `Judge Wishes must number only own goal and later words:\n${judgeWishesSection}`)

// 6. splitChatMessage
const msgDep = splitChatMessage("Three-part ship", [
  { n: 10, title: "Alpha", after: [] },
  { n: 11, title: "Beta", after: [] },
  { n: 12, title: "Gamma", after: [10] },
])
need(msgDep.split("\n").length === 2 && msgDep.includes("#10") && msgDep.includes("#11") && msgDep.includes("#12") && msgDep.includes("after #10"),
  `Unexpected dependent splitChatMessage:\n${msgDep}`)

const msgPar = splitChatMessage("Two-part ship", [
  { n: 20, title: "First", after: [] },
  { n: 21, title: "Second", after: [] },
])
need(msgPar.split("\n").length === 2 && msgPar.includes("#20") && msgPar.includes("#21"),
  `Unexpected parallel splitChatMessage:\n${msgPar}`)

// 7. add() lowers part.words when the 30-word cap drops old whole-wish words
store.save("project", proj)
const savedPart = store.save("quest", {
  ...partQuest,
  id: "q-cap-test",
  n: 99,
  state: "posted",
  words: ["Whole 1", "Whole 2"],
  part: { from: "q-cap-test", goal: "Whole goal", words: 2 },
})
let cur: Quest = savedPart
for (let i = 1; i <= 28; i++) cur = quests.add(cur, `Own word ${i}`)
need(cur.words?.length === 30 && cur.part?.words === 2, `At 30 words part.words must still be 2, got len=${cur.words?.length} pw=${cur.part?.words}`)
cur = quests.add(cur, "Own word 29")
need(cur.words?.length === 30 && cur.part?.words === 1 && cur.words[0] === "Whole 2",
  `At 31st word Whole 1 falls out and part.words must drop to 1: len=${cur.words?.length} pw=${cur.part?.words} first=${cur.words?.[0]}`)
need(prompts.wishesOf(cur).length === 30 && prompts.wishesOf(cur)[1]?.text === "Own word 1" && prompts.wishesOf(cur)[29]?.text === "Own word 29",
  "wishesOf must keep all 29 own words after Whole 1 falls out")
cur = quests.add(cur, "Own word 30")
need(cur.words?.length === 30 && cur.part?.words === 0 && cur.words[0] === "Own word 1",
  `At 32nd word Whole 2 falls out and part.words must drop to 0: pw=${cur.part?.words} first=${cur.words?.[0]}`)
cur = quests.add(cur, "Own word 31")
need(cur.words?.length === 30 && cur.part?.words === 0 && cur.words[0] === "Own word 2",
  `part.words must clamp at 0: pw=${cur.part?.words}`)

console.log("All campaign checks passed.")
