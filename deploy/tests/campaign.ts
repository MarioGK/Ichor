/**
 * Unit tests for src/campaign.ts, wishesOf() on cut parts, prompt differences for cut vs normal quests,
 * and add() lowering part.words when the 30-word cap drops older whole-wish words.
 */
import {
  campaignContext,
  campaignName,
  canCut,
  distinctFiles,
  FILES_MOST,
  hasSplit,
  nextOrder,
  orderShifts,
  PARTS_MOST,
  readSplit,
  sortsThroughGod,
  SPLIT_GOAL_MAX,
  SPLIT_MAX,
  SPLIT_MIN,
  splitChatMessage,
  tooBig,
} from "../../src/campaign.ts"
import * as prompts from "../../src/prompts.ts"
import * as quests from "../../src/quests.ts"
import * as store from "../../src/store.ts"
import type { Message, Project, Quest, Task } from "../../src/types.ts"
import { questAdditions } from "../../src/web/quest.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// 1. Limits & tooBig
need(PARTS_MOST === 3 && FILES_MOST === 15, `Unexpected limits: PARTS_MOST=${PARTS_MOST}, FILES_MOST=${FILES_MOST}`)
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

const bigTasks = tooBig([{ files: ["a.ts"] }, { files: ["b.ts"] }, { files: ["c.ts"] }, { files: ["d.ts"] }])
need(bigTasks && bigTasks.tasks === 4 && bigTasks.reasons.length === 1 && bigTasks.reasons[0]!.includes("4 tasks"),
  `Expected 4 tasks to be tooBig: ${JSON.stringify(bigTasks)}`)

const bigFiles = tooBig([{ files: mkFiles(16) }])
need(bigFiles && bigFiles.files === 16 && bigFiles.reasons.length === 1 && bigFiles.reasons[0]!.includes("16 different files"),
  `Expected 16 files to be tooBig: ${JSON.stringify(bigFiles)}`)

const bigBoth = tooBig([
  { files: mkFiles(6, "a/") },
  { files: mkFiles(6, "b/") },
  { files: mkFiles(6, "c/") },
  { files: mkFiles(2, "d/") },
])
need(bigBoth && bigBoth.tasks === 4 && bigBoth.files === 20 && bigBoth.reasons.length === 2,
  `Expected both task and file reasons: ${JSON.stringify(bigBoth)}`)

// 2. canCut
need(canCut({}), "Fresh quest must allow cutting")
need(canCut({ part: undefined, replanned: undefined }, 0), "Fresh quest in a God campaign must allow cutting")
need(!canCut({ part: { from: "q1", goal: "whole", words: 1 } }), "A part must never be cut again")
need(!canCut({ replanned: "try 1 failed" }), "A replanned quest must not allow cutting")
need(!canCut({}, 1), "A quest with done tasks must not allow cutting")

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
need(plainLeader.includes('"split":[') && plainLeader.includes("more than three tasks") && plainLeader.includes('never as "quest 1"'),
  `Normal leader prompt must include cut rule:\n${plainLeader}`)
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

// 8. sortsThroughGod, campaignName, add() follow-up campaign inheritance, act(say) routing, and questAdditions UI helper
need(campaignName("  Monthly   invoices \n") === "Monthly invoices", "campaignName must normalize whitespace")
need(campaignName("") === "Campaign", "empty campaignName must fall back to Campaign")

for (const st of ["working", "judging", "push?"] as const) {
  need(sortsThroughGod({ state: st }), `sortsThroughGod must be true for ${st}`)
  need(sortsThroughGod({ state: "paused", before: st }), `sortsThroughGod must be true for paused from ${st}`)
}
for (const st of ["posted", "planning", "asking", "stuck", "pushing", "going", "delivered", "stopped"] as const) {
  need(!sortsThroughGod({ state: st }), `sortsThroughGod must be false for ${st}`)
}
for (const before of ["posted", "planning", "asking"] as const) {
  need(!sortsThroughGod({ state: "paused", before }), `sortsThroughGod must be false for paused from ${before}`)
}

// add() follow-up joins campaign when delivered/stopped quest has one, and stays plain when it does not.
const delCamp = store.save("quest", {
  ...plainQuest, id: "q-del-camp", n: 101, state: "delivered",
  campaign: { id: "camp-follow", name: "Billing", order: 1 },
})
const fCamp = quests.add(delCamp, "Also add PDF export")
need(fCamp.id !== delCamp.id && fCamp.campaign?.id === "camp-follow" && fCamp.campaign.name === "Billing" && fCamp.campaign.order === 2,
  `Follow-up from delivered campaign quest must join campaign at order 2: ${JSON.stringify(fCamp.campaign)}`)

const stopCamp = store.save("quest", {
  ...plainQuest, id: "q-stop-camp", n: 102, state: "stopped",
  campaign: { id: "camp-follow", name: "Billing", order: 2 },
})
const fStop = quests.add(stopCamp, "Retry billing with simpler flow")
need(fStop.campaign?.id === "camp-follow" && fStop.campaign.order === 3,
  `Follow-up from stopped campaign quest must get next free order 3: ${JSON.stringify(fStop.campaign)}`)

const delPlain = store.save("quest", { ...plainQuest, id: "q-del-plain", n: 103, state: "delivered", campaign: undefined })
const fPlain = quests.add(delPlain, "Follow-up without campaign")
need(!fPlain.campaign, `Follow-up from non-campaign quest must not invent a campaign: ${JSON.stringify(fPlain.campaign)}`)

// act(say) routes working/judging/push?/paused-from-working through wish() with Message.about, while planning/asking/stuck call add() directly.
const ownerUser = store.save("user", { id: "u-camp-owner", name: "Owner", email: "o@test.invalid", role: "owner", at: 1 })
const qWorkAct = store.save("quest", { ...plainQuest, id: "q-act-work", n: 104, state: "working", words: ["Original"] })
const actRes = quests.act(qWorkAct, "say", "New topic from quest page", ownerUser.id)
need(!!actRes?.note, "act(say) on working quest must return { note }")
const actMsg = store.get("message", actRes!.note!)
need(actMsg && actMsg.about === qWorkAct.id && actMsg.note === "open" && actMsg.by === ownerUser.id && actMsg.text === "New topic from quest page",
  `act(say) must create open note with about=quest.id and writer: ${JSON.stringify(actMsg)}`)
need(store.get("quest", qWorkAct.id)!.words?.length === 1, "act(say) on working quest must not mutate quest.words directly")

const qPausedWork = store.save("quest", { ...plainQuest, id: "q-act-pw", n: 105, state: "paused", before: "judging", words: ["Orig"] })
const actPausedRes = quests.act(qPausedWork, "say", "Addition while paused from judging", ownerUser.id)
need(!!actPausedRes?.note && store.get("message", actPausedRes!.note!)?.about === qPausedWork.id,
  "act(say) on quest paused from judging must create note with about")

const qPlanAct = store.save("quest", { ...plainQuest, id: "q-act-plan", n: 106, state: "planning", words: ["Orig"] })
const actPlanRes = quests.act(qPlanAct, "say", "Clarify during planning", ownerUser.id)
need(!actPlanRes?.note && store.get("quest", qPlanAct.id)!.words?.includes("Clarify during planning"),
  "act(say) during planning must keep direct add()")

// questAdditions UI helper: sorting -> shows line; became next quest -> links to next quest; steered into same quest -> hidden.
const qNextTarget: Quest = { ...plainQuest, id: "q-ui-next", n: 202, title: "Slack overdue alerts" }
const uiMsgs: Message[] = [
  { id: "m-sort", project: proj.id, from: "you", text: "Add webhook retries", about: qWorkAct.id, note: "open", at: 100 },
  { id: "m-next", project: proj.id, from: "you", text: "Add Slack overdue alerts", about: qWorkAct.id, note: "done", became: { kind: "quest", quest: qNextTarget.id }, quest: qNextTarget.id, at: 200 },
  { id: "m-same", project: proj.id, from: "you", text: "Use UTF-8 BOM", about: qWorkAct.id, note: "done", became: { kind: "steer", quest: qWorkAct.id }, quest: qWorkAct.id, at: 300 },
]
const rows = questAdditions(qWorkAct, uiMsgs, [qWorkAct, qNextTarget], undefined, ["Add webhook retries", "Fresh optimistic addition"])
need(rows.length === 3, `Expected 3 visible addition rows (1 open, 1 next, 1 unique pending), got ${JSON.stringify(rows)}`)
need(rows[0]!.kind === "sorting" && rows[0]!.text === "Add webhook retries", "Open addition must show sorting line")
need(rows[1]!.kind === "next" && rows[1]!.quest?.id === qNextTarget.id && rows[1]!.href?.includes(qNextTarget.id),
  `Next-quest addition must link to target quest: ${JSON.stringify(rows[1])}`)
need(rows[2]!.kind === "sorting" && rows[2]!.text === "Fresh optimistic addition", "Pending optimistic addition must show immediately and dedupe against live message")
need(!rows.some(r => r.text === "Use UTF-8 BOM"), "Addition steered into this quest must disappear")

console.log("All campaign checks passed.")
