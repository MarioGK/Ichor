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

// A builder touching both features used to serialize the two disjoint edits.
function bridge(waitForJoin = false) {
  const files = [["./inbox/list.ts"], ["inbox/", "map.ts"], ["map.ts"]]
  return readTasks(files.map((paths, i) => ({
    n: i + 1, title: "Edit " + i, brief: "Update " + paths, files: paths,
    after: waitForJoin && i === 2 ? [2] : [],
  }))).map(t => ({ ...t, state: "waiting" as const }))
}

function batches(tasks: ReturnType<typeof bridge>) {
  const result: number[][] = []
  while (tasks.length) {
    const runnable = readyTasks(tasks)
    assert.ok(runnable.length, "The plan contains a cycle")
    result.push(runnable.map(t => t.n))
    const done = new Set(runnable.map(t => t.n))
    tasks = tasks.filter(t => !done.has(t.n)).map(t => ({ ...t, after: t.after.filter(n => !done.has(n)) }))
  }
  return result
}
const independent = bridge()
console.log("Overlapping edits", batches(independent))
assert.deepEqual(batches(independent), [[1, 3], [2]])
assert.deepEqual(independent[1]!.held, [{ n: 1, file: "inbox/list.ts" }, { n: 3, file: "map.ts" }])
assert.deepEqual(batches(bridge(true)), [[1], [2], [3]], "Keep a real prerequisite even if it costs a wave")

// Keep the Leader's original file order when upstream work constrains a writer.
const guarded = readTasks([
  { n: 1, title: "Base", brief: "Prepare base", files: ["base.ts"] },
  { n: 2, title: "Apply", brief: "Use the base", files: ["output.ts"], after: [1] },
  { n: 3, title: "Finish", brief: "Finish output", files: ["output.ts"] },
])
assert.deepEqual(guarded[2]!.after, [2])
