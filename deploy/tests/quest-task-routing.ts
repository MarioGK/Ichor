import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest, Task } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-quest-routing-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const cheap = "opencode/deepseek/deepseek-v4-flash"
  const strong = "claudeAgent/claude-opus-5-6:medium"
  const now = Date.now()
  const row = (key: string, maker: string) => {
    const [provider, ...parts] = key.split("/")
    const id = parts.join("/").split(":")[0]!
    return { id: provider, driver: provider, canRun: true, more: 0, models: [
      { id, key: provider + "/" + id, name: id, maker, levels: ["medium"], favorite: false },
    ] }
  }
  writeFileSync(join(home, "models.json"), JSON.stringify({ v: 1, servers: [
    { id: "listed", at: now, ok: true, more: 0, providers: [row(cheap, "DeepSeek"), row(strong, "Anthropic")] },
  ] }))
  const store = await import("../../src/store.ts")
  const { dispatchTask, readTasks, resetTaskForRetry } = await import("../../src/quests.ts")
  const { chosenFields, supportsTask } = await import("../../src/task-dispatch.ts")
  const { spent, clearLimits } = await import("../../src/models.ts")
  for (const id of ["listed", "unknown"]) {
    const s = store.save("server", { id, on: true, ssh: null })
    store.show("server", { ...s, load: { online: true, at: now, cores: 8, freeGb: 12, totalGb: 16, diskGb: 100, load1: 0 } })
    assert.equal(supportsTask(s, cheap), id === "listed")
  }
  const p: Project = {
    id: "p", name: "Routing", branch: "main", url: "", rule: "any", servers: [], push: "ask", teach: [], fallback: "auto",
    models: { god: strong, party: strong, helper: strong, leader: strong, judge: strong }, allowed: { party: [cheap] },
  }
  const q: Quest = { id: "q", n: 1, project: p.id, title: "Copy", goal: "Fix spelling", state: "working", round: 1, at: now }
  const raw = { n: 1, title: "Fix a typo", brief: "Correct spelling in copy.txt", files: ["copy.txt"], hard: 1, risk: "low", riskWhy: "Only wording changes." }
  const [a] = readTasks([raw], p)
  assert(a && a.hard === 1 && a.risk === "low" && a.riskWhy === raw.riskWhy && a.modelSource === "automatic" && a.modelWhy)
  const choice = dispatchTask(p, a, q)
  assert("model" in choice && choice.model === cheap)
  const changed = dispatchTask(p, a, { ...q, small: true, words: ["Change sign-in permissions"] })
  assert("model" in changed && changed.model === strong)
  const override = { ...q, own: { party: strong } }
  const selected = dispatchTask(p, a, override)
  assert("model" in selected && selected.model === strong && selected.modelSource === "owner")
  const resumed = { ...a, ...chosenFields(a, selected, override) }
  assert.deepEqual(dispatchTask(p, resumed, q), choice)
  spent(cheap, "429")
  assert("wait" in dispatchTask(p, a, q))
  clearLimits()
  assert.deepEqual(dispatchTask(p, a, q), choice)
  assert("wait" in dispatchTask({ ...p, allowed: {} }, a, q))

  const [hard] = readTasks([{ ...raw, n: 2, after: [1], hard: 5, risk: "high", riskWhy: "Changes storage." }], p, { after: 1, done: [1] })
  assert(hard && hard.n === 2 && hard.after[0] === 1 && hard.hard === 5 && hard.risk === "high")
  const risky = dispatchTask(p, hard, q)
  assert("model" in risky && risky.model === strong)
  const legacy = dispatchTask(p, { title: "Change sign-in", brief: "Change authentication permissions" }, q)
  assert("model" in legacy && legacy.model === strong)

  const taught = { ...p, teach: [{ id: "copy", name: "Copy", model: cheap, for: "spelling", examples: [] }] }
  const [explicit, taughtTask] = readTasks([{ ...raw, model: strong }, { ...raw, n: 2, model: strong, rule: "R1" }], taught)
  assert(explicit && explicit.modelSource === "owner" && explicit.model === strong && !explicit.rule)
  assert(taughtTask && taughtTask.modelSource === "rule" && taughtTask.rule?.id === "copy" && taughtTask.model === cheap)
  const task: Task = { ...taughtTask, id: "q-2", quest: q.id, state: "waiting", tries: 0 }
  const replaced = resetTaskForRetry(task, { model: cheap })
  assert(replaced.modelSource === "owner" && !replaced.rule && !replaced.stands)
  console.log("ok quest task routing: plan, replan, old tasks, host evidence, waits, recovery, rules and owner replacements")
} finally {
  rmSync(home, { recursive: true, force: true })
}
