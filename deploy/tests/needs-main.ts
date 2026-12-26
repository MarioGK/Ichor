/**
 * A part that needs work from the main branch:
 * - the builder's prompt names needs_main, the scout's does not
 * - what it is told afterwards names the quest branch, what was needed and the branch to push
 */
import * as prompts from "../../src/prompts.ts"
import type { Project, Quest, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const project: Project = {
  id: "proj-need",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "trunk",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
}

const quest: Quest = {
  id: "q-need",
  n: 58,
  project: project.id,
  title: "Join once",
  goal: "Join once, at the end.",
  state: "working",
  round: 1,
  at: Date.now(),
}

const builder: Task = {
  id: "q-need-1",
  quest: quest.id,
  n: 1,
  title: "Build",
  brief: "Build it",
  role: "builder",
  done_means: "It works",
  after: [],
  state: "waiting",
  tries: 0,
}

const x = { base: "origin/ichor/q58", branch: "ichor/q58-1", before: [], files: "" }
const built = prompts.party(project, quest, builder, x)
need(built.includes('"needs_main"') && built.includes("live on trunk") && built.includes("Never merge trunk yourself"),
  `The builder must be told how to ask for newer work:\n${built}`)
const scouted = prompts.party(project, quest, { ...builder, role: "scout" }, x)
need(!scouted.includes("needs_main"), `A scout changes nothing and needs no newer work:\n${scouted}`)

const told = prompts.tookMain("ichor/q58", "the new join step", "ichor/q58-1-abc")
need(told.includes("origin/ichor/q58") && told.includes("the new join step") && told.includes("git push -u origin HEAD:ichor/q58-1-abc"),
  `It must name the quest branch, the need and the branch to push:\n${told}`)

console.log("All needs-main checks passed.")
