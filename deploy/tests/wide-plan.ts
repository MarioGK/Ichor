import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fitsParallelPlan, intactPlan } from "../../src/engine/plan-parallel.ts"
import { godRead, leader, repair, replan } from "../../src/prompts.ts"
import type { Project, Quest, Task } from "../../src/types.ts"

function builders(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    n: i + 1, role: "builder" as const, files: [`src/part-${i + 1}.ts`], after: [] as number[],
  }))
}

const wide = builders(15)
assert(intactPlan(wide, wide))
assert(!intactPlan([...wide, { n: 16 }], wide))
assert(!intactPlan(wide.map(t => t.n === 2 ? { ...t, after: [16] } : t), wide))
assert(fitsParallelPlan(wide, 8), "15 disjoint builders fit two waves of eight")
assert(!fitsParallelPlan(wide, 7), "seven slots require a third wave")
assert(!fitsParallelPlan(builders(16), 16), "extra capacity cannot lift the file limit")
assert(!fitsParallelPlan(builders(4), 4), "ordinary plans need no exception")
for (let count = 5; count < 15; count++) {
  assert(fitsParallelPlan(builders(count), Math.ceil(count / 2)), `${count} builders fit two waves`)
}

const first = wide[0]!
const rest = wide.slice(1)
for (const files of [[], ["./src/part-2.ts"], ["src/"], ["src/*.ts"], [...first.files, "extra.ts"]]) {
  assert(!fitsParallelPlan([{ ...first, files }, ...rest], 15), `Invalid ownership: ${JSON.stringify(files)}`)
}
assert(!fitsParallelPlan([{ ...first, role: "scout" }, ...rest], 15))
const dependent = wide.map(t => ({ ...t, after: t.n > 8 ? [1] : [] }))
assert(fitsParallelPlan(dependent, 8), "seven siblings can share a prerequisite")
dependent[14]!.after = [9]
assert(!fitsParallelPlan(dependent, 15), "1 → 9 → 15 requires three waves even with idle slots")

const p: Project = { id: "p", name: "Example", url: "", branch: "main", rule: "any", servers: [],
  push: "ask", models: { god: "m", leader: "m", party: "m", helper: "m", judge: "m" } }
const q: Quest = { id: "q", n: 1, project: p.id, title: "Update", goal: "Update all parts",
  by: "owner", state: "planning", at: 1, round: 1 }
const context = { brief: "", tavern: "", files: "" }
const ichor = { ...p, url: process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor" }
assert.match(leader(ichor, q, context), /automatically runs bun x tsc --noEmit/)
assert.doesNotMatch(leader(p, q, context), /automatically runs bun x tsc --noEmit/)
const plan = leader(p, q, { ...context, canCut: true })
const revised = replan(p, q, { ...context, questBranch: "q1", done: [], failed: [], left: [], startAt: 1 })
const task: Task = { ...first, id: "t", quest: q.id, title: "Fix", brief: "Fix failure",
  role: "repair", state: "waiting", tries: 0 }
const fix = repair(p, q, task, { base: "origin/q1", branch: "fix", questBranch: "q1" })

function checkSkill(name: string, ...prompts: string[]) {
  const source = readFileSync(new URL(`../../.claude/skills/${name}/SKILL.md`, import.meta.url), "utf8")
  const body = source.split(/^---\s*$/m)[2]?.trim()
  assert(body, `Missing skill body for ${name}`)
  for (const prompt of prompts) {
    assert.equal(prompt.split(body).length, 2, `Expected ${name} exactly once`)
    assert(!prompt.includes(`name: ${name}`), "Skill metadata leaked into the prompt")
  }
}
checkSkill("ichor-parallel-plan", plan, revised)
checkSkill("ichor-repair", fix)
for (const prompt of [plan, godRead("", [], false, undefined, { cutForm: true })]) {
  assert.match(prompt, /15 disjoint builders within 15 files (?:and|in) two waves/)
}
console.log("15 builders fit 8 slots, fail at 7. Ownership, dependencies and prompt skills passed.")
