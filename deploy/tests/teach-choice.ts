/**
 * The rules of "Teach" count: the Leader is told them, the same plan answer follows a changed rule,
 * a limit leads to the next fitting model, and the Angel is not the model that built the quest.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest, Task, TeachRule } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-teach-choice-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

let code = 0
try {
  const prompts = await import("../../src/prompts.ts")
  const { readTasks, standsAfter } = await import("../../src/quests.ts")
  const { clearLimits, pick, spent } = await import("../../src/models.ts")

  const rules: TeachRule[] = [
    { id: "ui", model: "x/bee", name: "Bee", for: "Pages and design", examples: ["Make the start page nicer"] },
    { id: "code", model: "x/cee", name: "Cee", for: "Engine and data", examples: ["Quests run twice after a restart"] },
    { id: "video", model: "x/dee", name: "Dee", for: "Video encoding", examples: ["Shrink the intro video"] },
  ]
  const models = { god: "x/ant", leader: "x/ant", party: "x/ant", judge: "x/ant", helper: "x/ant" }
  const p = { id: "p", name: "Lantern", url: "", branch: "main", rule: "any", servers: [], push: "ask", models, allowed: { party: ["x/bee", "x/cee"], judge: ["x/bee"] }, teach: rules } as unknown as Project
  const quest = { id: "q", n: 1, project: "p", title: "Make the start page nicer", goal: "The start page looks calm", state: "planning", round: 1, at: 1 } as unknown as Quest
  const x = { brief: "You are a Leader.", tavern: "", files: "" }
  const replanX = { ...x, questBranch: "ichor/q1", done: [], failed: [], left: [], startAt: 1 }

  // 1. The Leader's prompt holds the rules, the examples that fit and "rule".
  for (const [label, text] of [["leader", prompts.leader(p, quest, x)], ["replan", prompts.replan(p, quest, replanX)]] as const) {
    for (const known of ["The owner's rules, the first one that fits wins:", "R1 x/bee", "R2 x/cee", "Make the start page nicer\"", '"model":"","rule":""'])
      need(text.includes(known), `The ${label} prompt misses ${known}:\n${text}`)
    need(!text.includes("Quests run twice after a restart"), `The ${label} prompt holds an example that does not fit:\n${text}`)
    need(!text.includes("These rules win over"), "Without older words nothing is said about them.")
  }
  need(prompts.modelGuide({ ...p, routing: "Use bee." })?.includes("These rules win over the owner's older words."), "Older words must be outranked.")

  // 2. Without any rules it lists the allowed models without telling the Leader to use the first party model for simple work.
  const none = { ...p, teach: [] }
  const expected = "Party (scout, builder, tester): x/ant, x/bee, x/cee\nAngel: x/ant, x/bee\nLeave \"model\" empty unless the person explicitly names a model in this quest, so Ichor picks from each task's \"hard\" and \"risk\" assessment. Leave \"model\" or \"judge\" (the model of the Angel) empty to use the usual model of that tier."
  need(prompts.modelGuide(none) === expected, `Without rules the model text changed:\n${prompts.modelGuide(none)}`)
  need(!prompts.modelGuide(none)!.includes("x/ant for simple parts"), "Without rules the guide must not push the first party model for simple work.")
  need(!prompts.leader(none, quest, x).includes('"rule"'), "Without rules a task has no rule to name.")

  // 3. readTasks: with a rule, an unusable rule, a named model, nothing.
  const plan = [
    { n: 1, title: "Make the start page nicer", brief: "The page", model: "x/bee", rule: "R1" },
    { n: 2, title: "Shrink the intro video", brief: "Video encoding", model: "", rule: "R3" },
    { n: 3, title: "Engine data", brief: "Repair the engine data", model: "x/cee" },
    { n: 4, title: "Zzz", brief: "Qqq" },
  ]
  const [ruled, unusable, named, bare] = readTasks(plan, p)
  need(ruled!.model === "x/bee" && ruled!.rule?.id === "ui" && !ruled!.stands, `A task with a rule: ${JSON.stringify(ruled)}`)
  need(unusable!.rule?.id === "video" && unusable!.stands?.why === "allow" && unusable!.stands.for === "Dee" && unusable!.model !== "x/dee", `A task with an unusable rule: ${JSON.stringify(unusable)}`)
  need(named!.model === "x/cee" && named!.rule?.id === "code", `A task with a named model: ${JSON.stringify(named)}`)
  need(!bare!.model && !bare!.rule && !bare!.stands, `A task with nothing: ${JSON.stringify(bare)}`)
  need(!readTasks(plan)[0]!.model, "Without a God a task has no model, as before.")

  // 4. A changed rule changes the chosen model for the same plan answer.
  const answer = [{ n: 1, title: "Make the start page nicer", brief: "The page", rule: "R1" }]
  const changed = { ...p, teach: [{ ...rules[0]!, model: "x/cee" }, ...rules.slice(1)] }
  need(readTasks(answer, p)[0]!.model === "x/bee" && readTasks(answer, changed)[0]!.model === "x/cee", "A changed rule must change the chosen model.")

  // 5. At a limit the next fitting model comes before the next in the list; an explicit "ask" waits.
  clearLimits()
  spent("x/bee")
  const got = (r: ReturnType<typeof pick>) => ("model" in r ? r.model : "waits")
  const work = { wanted: "x/bee", fit: ["x/bee", "x/cee"] }
  need(got(pick(p, "party", work)) === "x/cee", `Next fitting, without a word about limits: ${JSON.stringify(pick(p, "party", work))}`)
  need(got(pick({ ...p, fallback: "auto" }, "party", work)) === "x/cee", "Next fitting, on its own.")
  need(got(pick({ ...p, fallback: "ask" }, "party", work)) === "waits", "An explicit ask still asks.")
  need(got(pick(p, "party", { wanted: "x/bee" })) === "waits", "With nothing that fits it asks, as before.")
  need(got(pick(p, "party", { ...work, own: { party: "x/bee" } })) === "waits", "The owner's choice for a quest stays.")

  // The task then says so, and takes it back when its own model runs it again.
  const task = { id: "q-1", quest: "q", n: 1, title: "t", brief: "b", model: "x/bee", after: [], state: "waiting", tries: 0 } as Task
  const stands = standsAfter(p, quest, task, "x/cee")
  need(stands?.why === "limit" && stands.for, `A limit must leave a note: ${JSON.stringify(stands)}`)
  clearLimits()
  need(standsAfter(p, quest, { ...task, stands }, "x/bee") === undefined, "Its own model takes the note away.")

  // 6. The chosen Angel stays as long as it can work, also when it built the quest itself: the others in the list are stand-ins for its limit.
  need(got(pick(p, "judge", { avoid: ["x/ant"] })) === "x/ant", "A stand-in takes the place of a model that has reached no limit.")
  need(got(pick({ ...p, fallback: "auto" }, "judge", { avoid: ["x/ant"] })) === "x/ant", "A stand-in takes the place of a model that has reached no limit.")
  spent("x/ant")
  need(got(pick({ ...p, fallback: "auto" }, "judge", { avoid: ["x/ant"] })) === "x/bee", "At its limit the stand-in does not take over.")
  clearLimits()
  need(got(pick(p, "judge", { avoid: ["x/ant"], own: { judge: "x/ant" } })) === "x/ant", "The owner's choice of Angel stays.")

  need(prompts.GOD.length <= 400, `The God's fixed text is ${prompts.GOD.length} characters.`)
  console.log("ok teach-choice: the rules reach the Leader, a changed rule changes the model, a limit takes the next fitting one with a note, the Angel changes only at its limit")
} catch (e) {
  console.error(e)
  code = 1
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
