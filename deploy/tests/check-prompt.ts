/**
 * Leader and replan prompts instruct on Done means, proof, files that follow and side-by-side parts, and the Angel allows files that had to
 * follow a change, but no loosened tests and nothing unrelated.
 */
import * as prompts from "../../src/prompts.ts"
import { Q36_REFUSAL } from "../fixtures/follow.ts"
import type { Project, Quest, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const project: Project = {
  id: "proj-check",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
}

const TITLE_MARK = "QUEST_TITLE_MARK_7f9a"
const GOAL_MARK = "QUEST_GOAL_MARK_3c2e"
const WORDS_MARK = "QUEST_WORDS_MARK_8b1d"

const quest: Quest = {
  id: "q-check",
  n: 22,
  project: project.id,
  title: `Make checks fair ${TITLE_MARK}`,
  goal: `Ship the whole feature ${GOAL_MARK} across every surface.`,
  words: [`Also keep ${WORDS_MARK} in mind for the whole quest.`],
  state: "working",
  round: 1,
  at: Date.now(),
}

const builderTask: Task = {
  id: "q-check-1",
  quest: quest.id,
  n: 1,
  title: "Add merge-tree pre-check",
  brief: "BUILDER_BRIEF_MARK: test merge-tree before starting a helper check.",
  role: "builder",
  done_means: "BUILDER_DONE_MARK: bun run check passes and merge-tree runs before helper check.",
  files: ["src/quests.ts"],
  after: [],
  state: "running",
  tries: 1,
}

const repairTask: Task = {
  id: "q-check-2",
  quest: quest.id,
  n: 2,
  title: "Bring it together with what others changed",
  brief: "REPAIR_BRIEF_MARK: solve the conflict in shared.txt without losing either side.",
  role: "repair",
  done_means: "REPAIR_DONE_MARK: shared.txt keeps both sides and bun run check passes.",
  files: ["shared.txt", "src/quests.ts"],
  after: [],
  state: "running",
  tries: 1,
}

const leaderPrompt = prompts.leader(project, quest, { brief: "You are a Leader.", tavern: "", files: "" })
const replanPrompt = prompts.replan(project, quest, {
  brief: "You are a Leader.",
  tavern: "",
  files: "",
  questBranch: "ichor/q22",
  done: [],
  failed: [builderTask],
  left: [],
  startAt: 2,
})

for (const [label, text] of [["leader", leaderPrompt], ["replan", replanPrompt]] as const) {
  const line = text.split("\n").find(l => l.startsWith('"done_means":'))
  need(line, `${label} prompt must have a "done_means" line`)
  need(/repository and commands alone/i.test(line), `${label} done_means rule must require repository and commands alone`)
  need(/never from a picture/i.test(line) && /server/i.test(line) && /long trial/i.test(line), `${label} done_means rule must forbid picture, server and long trial`)
  const proofLine = text.split("\n").find(l => l.startsWith('"proof":'))
  need(proofLine && /fresh checkout/i.test(proofLine) && /before:true/i.test(proofLine), `${label} prompt must explain proof rules`)
  need(/never forbid/i.test(text) && /follow the change/i.test(text) && /lock files/i.test(text), `${label} prompt must forbid blocking follow-up files in brief/done_means`)
  need(/one builder per independent change with "after":\[\]/i.test(text) && /exact names, types and formats in briefs/i.test(text),
    `${label} prompt must let independent builders start together with the same interfaces`)
  need(/nobody compiles or tests a single task/.test(text), `${label} prompt must reserve checks for the joined work`)
  need(text.includes('{"waits":[N]}') && /origin\/ichor\/qN/.test(text), `${label} prompt must allow answering {"waits":[N]} for files only in another open quest`)
}

// A planned assertion can be wrong even when the requested work is complete.
const nullableCheck = "jq -e '.opensAt and .closesAt' settings.json"
const draft = prompts.party(project, quest, { ...builderTask, prove: [{ run: nullableCheck }] },
  { base: "origin/ichor/q22", branch: "ichor/q22-1", files: "", before: ["Hours disabled. Both times are null."] })
need(draft.includes(nullableCheck) && !draft.includes("If a plan command is wrong, answer done:false"),
  "An invalid planned check alone must not discard a completed builder branch")
need(draft.includes("keep the original check") && draft.includes("additional proof") && draft.includes("done:false for unfinished work"),
  "Builders must preserve the original proof and still report unfinished work")
for (const text of [leaderPrompt, replanPrompt]) {
  need(text.includes("disabled settings") && text.includes("null") && text.includes("temporary directories"),
    "Checks must reflect actual settings and create their own temporary directories")
}

// Judge prompt: allows files that had to follow and shows task notes beside Done means.
const notedTask: Task = {
  ...builderTask,
  notes: ["deploy/push.ts: added pdfjs-dist to dependency list", "deploy/tests/kinds.ts: updated count from 7 to 8"],
}
const judgeWithNotes = prompts.judge(project, quest, { tasks: [notedTask, repairTask], files: "" })
need(/had to follow the change/i.test(judgeWithNotes) && /loosened/i.test(judgeWithNotes) && /unrelated/i.test(judgeWithNotes),
  "judge prompt must allow follow-up files unless loosened or unrelated")
need(judgeWithNotes.includes(`${notedTask.done_means} (Notes: deploy/push.ts: added pdfjs-dist to dependency list; deploy/tests/kinds.ts: updated count from 7 to 8)`),
  `judge prompt must show task notes beside Done means:\n${judgeWithNotes}`)
need(!judgeWithNotes.includes(`${repairTask.done_means} (Notes:`), "judge prompt must omit Notes suffix when task has no notes")

// Fixture holds quest 36's refusal word for word.
need(
  Q36_REFUSAL === "deploy/push.ts and deploy/tests/kinds.ts are modified although the brief allows changes only to package.json and bun.lock among existing files; kinds.ts also loosens an exact count check from === 7 to >= 7 (diff line: need(manifest.length >= 7, ...)).",
  "Q36_REFUSAL fixture must match quest 36's refusal word for word",
)

console.log("All check-prompt checks passed.")
