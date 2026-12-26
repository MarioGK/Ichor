import assert from "node:assert/strict"
import { readTasks } from "../../src/quests.ts"
import { readyTasks } from "../../src/engine/ready-tasks.ts"
import { tooBig } from "../../src/campaign.ts"

const raw = ["one", "two", "api", "view"].map((name, i) => ({
  title: name, brief: name, n: i + 1, files: [name], after: name === "view" ? [3] : [],
}))
const plan = readTasks(raw).map(t => ({ ...t, state: "waiting" as const }))
// Two worker slots, unit duration per task. The last task depends on the API.
let rounds = 0
const pending = plan.map(t => ({ ...t }))
const waves: number[][] = []
while (pending.length) {
  const batch = readyTasks(pending).slice(0, 2)
  assert.ok(batch.length)
  waves.push(batch.map(t => t.n))
  for (const task of batch) pending.splice(pending.indexOf(task), 1)
  for (const t of pending) t.after = t.after.filter(dep => !batch.some(b => b.n === dep))
  rounds++
}
console.log({ waves, rounds, extraPlanRequest: !!tooBig(plan) })
assert.equal(rounds, 2)
assert.equal(tooBig(plan), undefined)

assert.deepEqual(waves, [[3, 1], [2, 4]])
assert.deepEqual(readyTasks([{ ...plan[2]!, state: "running" }, plan[3]!]), [])
assert.deepEqual(readyTasks([{ ...plan[2]!, state: "done" }, plan[3]!]), [plan[3]!])
