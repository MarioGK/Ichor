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
  const astra = "codex/gpt-6.3-astra:medium"
  const stalePro = "opencode/deepseek/deepseek-v4-pro"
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
    { id: "stale", at: now - 3_600_000, ok: true, more: 0, providers: [row(stalePro, "DeepSeek")] },
    { id: "listed", at: now, ok: true, more: 0, providers: [row(cheap, "DeepSeek"), row(strong, "Anthropic"), row(astra, "OpenAI")] },
  ] }))
  const store = await import("../../src/store.ts")
  const { dispatchTask, post, readTasks, resetTaskForRetry, tasksOf } = await import("../../src/quests.ts")
  const { chosenFields, planTask, supportsTask } = await import("../../src/task-dispatch.ts")
  const { readTryOutcome } = await import("../../src/teach-try.ts")
  const { routeAngel } = await import("../../src/task-routing.ts")
  const { spent, clearLimits } = await import("../../src/models.ts")
  for (const id of ["listed", "unknown", "stale"]) {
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
  const laneProject = store.save("project", { ...p, id: "lane", models: { ...p.models, party: astra } })
  const title = "Change sign-in permissions", goal = "Update access control"
  const oldQuest = post(laneProject, { title, goal })
  const oldTask = store.save("task", { id: oldQuest.id + "-1", quest: oldQuest.id, n: 1, title, brief: goal,
    model: cheap, after: [], state: "waiting", tries: 0 })
  const automatic = dispatchTask(laneProject, oldTask, oldQuest)
  assert("model" in automatic && automatic.model === astra && automatic.modelSource === "automatic", JSON.stringify(automatic))
  const owner = dispatchTask(laneProject, { ...oldTask, modelSource: "owner" }, oldQuest)
  assert("model" in owner && owner.model === cheap && owner.modelSource === "owner", JSON.stringify(owner))

  const starter = store.save("project", { ...laneProject, teach: undefined })
  for (const [goal, risk] of [
    ["Make all projects public", "high"],
    ["Make every new user an admin", "high"],
    ["Anyone can now edit all projects", "high"],
    ["Let every user edit every project", "high"],
    ["Let visitors download all files", "high"],
    ["Give all users full access", "high"],
    ["Disable 2FA", "high"],
    ["Remove all unused imports", "low"],
    ["Remove all trailing spaces", "low"],
    ["Remove all trailing spaces from all files", "low"],
    ["Fix the typo in the Delete all projects button", "low"],
    ["Fix the typo in the Delete all projects button and delete all projects", "high"],
    ["Remove all unused imports and erase all customer data", "high"],
    ["Remove all projects", "high"],
    ["Delete all projects", "high"],
    ["Erase all customer data", "high"],
    ["Fix a typo in the password verification message", "low"],
    ["Fix typo in the subscription label", "low"],
    ["Fix spelling in the refund button text", "low"],
    ["Fix typo in the database help text", "low"],
    ["Fix a typo in the password verification message and disable verification", "high"],
    ["Fix typo in the database help text and erase all customer data", "high"],
    ["Delete all customer accounts", "high"],
    ["Make private projects public by default", "high"],
    ["Let anonymous visitors read private projects", "high"],
    ["Allow unauthenticated visitors to download files", "high"],
    ["Fix typo in sign-in help text and disable verification", "high"],
    ["Fix typo in sign-in help text", "low"],
  ] as const) {
    const posted = post(starter, { title: goal, goal, small: true })
    const [task] = tasksOf(posted)
    assert(task && task.files === undefined, goal)
    assert.equal(task.risk, risk, goal)
    const routed = dispatchTask(starter, task, posted)
    assert("model" in routed && routed.model === (risk === "low" ? cheap : astra), goal)
  }

  const riskyTitle = "Fix spelling and disable password verification"
  for (const target of [{ model: cheap }, { families: ["deepseek-flash" as const] }]) {
    const project: Project = { ...laneProject, teach: [
      { id: "card123", name: "Flash", for: "Everyday spelling and wording", examples: [], ...target },
    ] }
    for (const rule of ["R1", "R99", ""]) {
      // Only a model named without a card is an explicit owner choice.
      const expected = rule ? astra : cheap
      const input = { ...raw, title: riskyTitle, brief: riskyTitle, hard: 5, risk: "high",
        riskWhy: "Changes password verification.", model: cheap, rule }
      const [planned] = readTasks([input], project)
      assert(planned && planned.model === expected && !planned.rule, JSON.stringify(planned))
      const routed = dispatchTask(project, planned, q)
      assert("model" in routed && routed.model === expected && !routed.rule, JSON.stringify(routed))
      const preview = readTryOutcome(project, riskyTitle, JSON.stringify({ parts: [{ ...input, what: riskyTitle }] }))
      assert(preview.kind === "done" && preview.parts[0]?.model === expected && !preview.parts[0].rule, JSON.stringify(preview))
    }
  }

  for (const model of ["opencode/deepseek/deepseek-v4.1-pro", stalePro]) {
    const project = { ...p, allowed: { party: [model, cheap] },
      teach: [{ id: "spell", name: "Spelling", for: "spelling", model, examples: [] }] }
    const preview = (selection: { rule: string } | { model: string }) =>
      readTryOutcome(project, raw.brief, JSON.stringify({ parts: [{ ...raw, what: raw.title, ...selection }] }))
    const predicted = preview({ rule: "R1" })
    assert(predicted.kind === "done" && predicted.parts[0]?.model === cheap && predicted.parts[0].stands?.why === "server", model)
    const routed = dispatchTask(project, a, q)
    assert("model" in routed && routed.model === cheap && routed.stands?.why === "server", model)
    assert.equal(preview({ model }).kind, "wait", model)
    assert("wait" in dispatchTask(project, a, { ...q, own: { party: model } }), model)
    assert("wait" in dispatchTask(project, a, { ...q, instead: { party: model } }), model)
  }

  const defaults = { ...p, teach: undefined }
  const typo = { title: "Fix the typo on the help page", brief: raw.brief }
  const lane = { ...typo, ...planTask(defaults, {}, typo, true) }
  assert(lane.rule?.id === "everyday" && lane.model === cheap)
  const sensitive = dispatchTask(defaults, lane, { ...q, small: true, words: ["Change sign-in permissions"] })
  assert("model" in sensitive && sensitive.model === strong && sensitive.rule?.id !== "everyday")
  const [migration] = readTasks([{ ...raw, title: "Migrate database storage", brief: "Migrate the database schema",
    files: ["schema.sql"], hard: 5, risk: "high", riskWhy: "Existing rows must survive.", rule: "R5" }], defaults)
  assert(migration && migration.model === strong && migration.rule?.id !== "everyday")
  const cards = [strong, cheap].map((model, i) => ({ id: `card${i}`, model, name: `Card ${i}`, for: "spelling", examples: [] }))
  const [marked] = readTasks([{ ...raw, rule: "R2" }], { ...p, teach: cards })
  assert(marked?.rule?.id === "card0" && marked.model === strong)
  const override = { ...q, own: { party: strong } }
  const selected = dispatchTask(p, a, override)
  assert("model" in selected && selected.model === strong && selected.modelSource === "owner")
  const resumed = { ...a, ...chosenFields(a, selected, override) }
  assert.deepEqual(dispatchTask(p, resumed, q), choice)
  spent(cheap, "429")
  assert("wait" in dispatchTask(p, a, q))
  const pinned = { ...q, own: { party: cheap } }
  const limited = dispatchTask(p, a, pinned)
  assert("wait" in limited && limited.cause === "limit")
  const replacement = dispatchTask(p, a, { ...pinned, instead: { party: strong } })
  assert("model" in replacement && replacement.model === strong && replacement.modelSource === "owner")
  clearLimits()
  const angels = { ...p, allowed: { ...p.allowed, judge: [cheap] } }
  for (const override of [{ own: { judge: cheap } }, { instead: { judge: cheap } }]) {
    const angel = routeAngel(angels, override, [cheap])
    assert("wait" in angel && angel.cause === "owner" && /strong/i.test(angel.wait))
  }
  assert.deepEqual(routeAngel(angels, {}, [cheap]), { model: strong })
  assert.deepEqual(dispatchTask(p, a, q), choice)
  assert("wait" in dispatchTask({ ...p, allowed: {} }, a, q))

  const [hard] = readTasks([{ ...raw, n: 2, after: [1], hard: 5, risk: "high", riskWhy: "Changes storage." }], p, { after: 1, done: [1] })
  assert(hard && hard.n === 2 && hard.after[0] === 1 && hard.hard === 5 && hard.risk === "high")
  const risky = dispatchTask(p, hard, q)
  assert("model" in risky && risky.model === strong)
  const legacy = dispatchTask(p, { title: "Change sign-in", brief: "Change authentication permissions" }, q)
  assert("model" in legacy && legacy.model === strong)

  const taught = { ...p, teach: [{ id: "copy", name: "Copy", model: cheap, for: "spelling", examples: [] }] }
  const [older, named] = readTasks([
    { n: 1, title: raw.title, brief: raw.brief, model: cheap },
    { ...raw, n: 2, model: cheap, rule: "" },
  ], { ...taught, rule: "only", servers: [] })
  assert(older?.model === cheap && older.modelSource === "rule" && older.rule?.id === "copy")
  assert(named?.model === cheap && named.modelSource === "owner" && !named.rule)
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
