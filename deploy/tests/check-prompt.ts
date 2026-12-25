/**
 * Checks that prompts.check omits quest title, goal and words for both builders and repairs,
 * keeps task brief, Done means, repair files and Ichor-made proofs (never builder-written checks),
 * says not to re-run Ichor's proofs, reads the diff, leaves the long trial to the Judge, never fails
 * for missing pictures, and that leader/replan instruct Leaders on Done means and proof.
 */
import * as prompts from "../../src/prompts.ts"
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

const ichorProofs = "[P1] $ bun run check — now: exit 0 (1.4s), before: exit 1 (0.9s)\nAll test files passed."

for (const [label, task] of [["builder", builderTask], ["repair", repairTask]] as const) {
  const out = prompts.check(project, quest, task, { questBranch: "ichor/q22", proofs: ichorProofs })
  need(!out.includes(TITLE_MARK), `${label} check prompt must not include quest title`)
  need(!out.includes(GOAL_MARK), `${label} check prompt must not include quest goal`)
  need(!out.includes(WORDS_MARK), `${label} check prompt must not include quest words`)
  need(out.includes(`Task ${task.n}: ${task.title}`), `${label} check prompt must include task number and title`)
  need(out.includes(task.brief), `${label} check prompt must include task brief`)
  need(out.includes(`Done means: ${task.done_means}`), `${label} check prompt must include Done means`)
  need(out.includes(ichorProofs), `${label} check prompt must include Ichor-made proofs`)
  need(!out.includes("Checks the builder named"), `${label} check prompt must not show builder-named checks`)
  need(!out.includes('"checks":'), `${label} check prompt must not ask for agent-written checks`)
  need(/do not (?:re-)?run/i.test(out), `${label} check prompt must tell helper not to re-run Ichor's proofs`)
  need(/another task is no fault/i.test(out), `${label} check prompt must say work belonging to another task is no fault`)
  need(/long trial/i.test(out) && /Angel/i.test(out), `${label} check prompt must leave the long trial to the Angel`)
  need(/pictures/i.test(out) && /builder's server/i.test(out) && /never fail/i.test(out), `${label} check prompt must never fail for missing pictures on this machine`)
  need(out.includes("git diff origin/ichor/q22...HEAD"), `${label} check prompt must compare diff with quest branch`)
  need(out.includes('"passed":true'), `${label} check prompt must keep JSON shape`)
  if (label === "repair") {
    need(out.includes("Files:") && out.includes("- shared.txt"), "repair check prompt must include repair files")
  }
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
}

// A task that joins a quest with what went live is judged by what still happens, not by lines that are gone (quest 51, measured with Haiku on 25 December).
{
  const base = { id: "t-join", quest: quest.id, n: 7, title: "Bring it together with what others changed", done_means: "Each of these is fixed and the checks pass.", after: [], state: "running", tries: 0, at: 1 }
  const join = { ...base, role: "repair", brief: "- The branch origin/ichor/q1 no longer merges with origin/main. Merge origin/main into your branch and solve the conflicts without losing either side." } as unknown as Task
  const said = prompts.check(project, quest, join, { questBranch: "ichor/q1" })
  need(said.includes("Gone lines are no fault") && said.includes("Fault only what no longer happens") && said.includes("newer than this work are no fault"), "a join must be judged by what still happens")
  const other = prompts.check(project, quest, { ...join, brief: "- The button does nothing." } as Task, { questBranch: "ichor/q1" })
  need(!other.includes("Gone lines are no fault"), "only joins get the rule for joins")
}

console.log("All check-prompt checks passed.")
