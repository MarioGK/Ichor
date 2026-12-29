/** Names, wait evidence, role filters and cross-workspace isolation on the Agents page. */
import assert from "node:assert/strict"
import type { Quest, Task } from "../../src/types.ts"
import { DEFAULT_FILTERS, summarizeOverview, type OverviewRow } from "../../src/web/game/agents-overview-model.ts"
import { activityOf, modelLabel, searchActivity, type WorkIndex } from "../../src/web/game/agents-overview-work.ts"
import { project, leaders } from "../made-up.ts"

const at = Date.now()
const quest: Quest = {
  id: "test", project: project.id, title: "Improve navigation", goal: "Find the right tab.", hero: leaders[0]!.id,
  n: 7, at, state: "working", round: 1,
}
const task: Task = { id: "b", quest: quest.id, n: 2, title: "Check narrow layouts", brief: "", after: [1], tries: 0, state: "waiting" }
const tasks = new Map([[quest.id + ":2", task]])
const quests = new Map([[quest.id, quest]])
const index: WorkIndex = {
  projects: new Map([[project.id, project]]), tasks, quests, leaders: new Map(leaders.map(l => [l.id, l])),
}
const row: OverviewRow = {
  id: "a", quest: quest.id, task: null, project: project.id, role: "judge", state: "running",
  model: "opencode/cliproxy/opencode-go/deepseek-v4.1-flash", provider: "opencode", server: "husk",
  started: at - 1000, ended: null, reason: null, usage: [],
}
const snapshot = { at, servers: [], rows: [
  row,
  { ...row, id: "b", role: "tester", task: 2, model: null, server: null, state: "waiting" as const },
  { ...row, id: "c", role: "leader", model: "codex/gpt-6.3-astra:medium", server: "delta" },
  { ...row, id: "d", role: "check", state: "failed" as const, ended: at, reason: "Usage limit" },
] }
// A wider window must reveal something. Ignore future timestamps and runs outside the 7d window.
const day = 86_400_000
for (const [age, earlier] of [
  [day, false], [day + 1, true], [7 * day, true], [7 * day + 1, false], [-1, false],
] as const) {
  const history = { at, servers: [], rows: [{ ...row, state: "completed" as const, ended: at - age }] }
  const result = summarizeOverview(history, DEFAULT_FILTERS, at)
  assert.equal(result.earlierInWeek, earlier, "Earlier run in 7d at age " + age)
  assert.equal(summarizeOverview(history, { ...DEFAULT_FILTERS, window: "7d" }, at).earlierInWeek, false)
}
console.log("PASS wider activity window excludes expired runs, future timestamps and runs already visible")
const { rows } = summarizeOverview(snapshot, DEFAULT_FILTERS, at)
const byId = (id: string) => rows.find(r => r.id === id)!
const matches = (q: string) => searchActivity(rows, q, index).map(r => r.id)
assert.equal(modelLabel(row.model!), "DeepSeek V4.1 Flash")
assert.equal(modelLabel("codex/gpt-6.3-astra:medium"), "GPT 6.3 Astra, medium")
assert.equal(modelLabel("antigravity/gemini-4-neon"), "Gemini Neon")
assert.equal(modelLabel("__unknown__"), "Unknown")
assert.equal(searchActivity(rows, "  ", index), rows)
assert.deepEqual(matches("ANGEL #7 deepseek v4.1"), ["a"])
assert.deepEqual(matches("opencode/cliproxy Angel"), ["a"])
assert.deepEqual(matches("lantern Sable DELTA"), ["c"])
assert.deepEqual(matches("task 2 narrow"), ["b"])
assert.deepEqual(matches("checker limit"), ["d"])
assert.deepEqual(matches("Not assigned"), ["b"])
const finished = [{ ...byId("d"), state: "completed" as const, model: null }]
for (const name of ["Done", "Completed", "Model unavailable"]) {
  assert.deepEqual(searchActivity(finished, name, index), finished, "Find the visible label " + name)
}
assert.deepEqual(searchActivity(finished, "Not assigned", index), [])
console.log("PASS Done, Completed and model availability labels")
for (const [role, id] of [["angel", "a"], ["judge", "a"], ["checker", "d"], ["check", "d"]] as const) {
  const s = summarizeOverview(snapshot, { ...DEFAULT_FILTERS, role }, at)
  assert.deepEqual(s.rows.map(r => r.id), [id])
}
console.log("PASS names, full IDs, token search, Angel and Checker workload filters")

const waiting = () => activityOf(byId("b"), index)
assert.equal(waiting().reason, undefined, "No guessing about missing dependencies")
tasks.set(quest.id + ":1", { ...task, n: 1, id: "a", state: "running" })
assert.equal(waiting().reason, "Blocked by task 1")
tasks.set(quest.id + ":1", { ...task, n: 1, id: "a", state: "done" })
assert.equal(waiting().reason, undefined)
quests.set(quest.id, { ...quest, wait: { key: "limit", n: 1, cause: "limit", at } })
assert.match(waiting().reason!, /model limit/)
assert.equal(waiting().attention, false)
quests.set(quest.id, { ...quest, state: "asking" })
assert.equal(waiting().attention, true)
assert.equal(activityOf(byId("d"), index).attention, false, "A past failure is not a current decision")
assert.equal(activityOf(byId("d"), index).reason, "Usage limit")
quests.set(quest.id, { ...quest, project: "other" })
assert.equal(waiting().quest, undefined)
assert.equal(waiting().task, undefined)
assert.equal(activityOf(byId("c"), index).leader, undefined)
assert.deepEqual(matches("Improve navigation"), [])
assert.deepEqual(matches("narrow layouts"), [])
assert.deepEqual(matches("Sable"), [])
assert.equal(activityOf({ ...byId("a"), quest: null, role: "god" }, index).title, "God chat")
console.log("PASS dependency evidence, owner decisions, failed reasons, workspace isolation and absent quests")
