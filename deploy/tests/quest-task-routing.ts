import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-quest-routing-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { workerModels: m, workerRules } = await import("../../src/worker-rules.ts")
  const cheap = "opencode/opencode-go/deepseek-v4.1-flash"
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
    { id: "listed", at: now, ok: true, more: 0, providers: [row(cheap, "DeepSeek"), row(m.flash, "DeepSeek"), row(m.helium, "Google"), row(m.neon, "Google"), row(strong, "Anthropic"), row(astra, "OpenAI")] },
  ] }))
  const store = await import("../../src/store.ts")
  // Exercise the shared model policy before loading the newer dispatch helpers.
  const { spent, clearLimits, pick, limitHit } = await import("../../src/models.ts")
  assert(!limitHit({ state: "done", text: "The API returned 429.", link: "" }), "Mentioning 429 in a completed answer must keep the selected model")
  assert(!limitHit({ state: "failed", why: "Connection lost", text: "The API returned 429.", link: "" }))
  assert(!limitHit({ state: "failed", why: "Server overloaded", text: "", link: "" }))
  const { dispatchTask, readTasks } = await import("../../src/quests.ts")
  const { supportsTask } = await import("../../src/task-dispatch.ts")
  const { readTryOutcome } = await import("../../src/teach-try.ts")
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
  const card = { id: "everyday", model: cheap, name: "DeepSeek", for: "Small work", examples: [] }
  const selected = { ...p, teach: [card] }
  const small = { ...q, small: true }
  for (const title of ["Fix a typo", "Review saved data", "Change the engine", "Editar o texto"]) {
    const [task] = readTasks([{ n: 1, title, brief: title, model: cheap, rule: "R1" }], selected)
    assert(task)
    for (const [project, quest, expected] of [
      [{ ...p, teach: undefined }, small, strong],
      [p, small, strong],
      [selected, q, strong],
      [selected, small, cheap],
      [{ ...p, models: { ...p.models, party: cheap } }, small, cheap],
    ] as const) {
      const actual = dispatchTask(project, task, quest)
      const preview = readTryOutcome(project, title, JSON.stringify({ small: quest.small, parts: [{ what: title, model: cheap, rule: "R1" }] }))
      assert("model" in actual && actual.model === expected, JSON.stringify(actual))
      assert(preview.kind === "done" && preview.parts[0]?.model === actual.model, JSON.stringify(preview))
    }
  }
  const task = { title: "One", brief: "Two" }
  for (const path of [
    "src/auth.ts", "src/access.ts", "src/keys.ts", "src/billing.ts", "src/engine/part.ts",
    "src/agent.ts", "src/orders/agent.ts", "src/moved.ts", "src/todos.ts",
    "src/orders/home.ts", "src/orders/memory.ts", "src/orders/leader.ts",
    "src/web/settings/tabs/live.tsx", "src/web/settings/tabs/memory.tsx", "src/web/settings/tabs/hire.tsx",
    "src/web/game/servers.tsx", "src/web/outbox.ts", "src/web/composer.tsx", "src/web/live.ts",
    "src/web/kept-text.ts", "src/web/share-pending.ts", "src/web/sw.js",
    "src/web/cite.tsx", "src/web/game/notes.tsx", "src/web/voice/keep.ts", "src/web/game/question.tsx",
    "src/web/game/chat.tsx", "src/web/game/golive.tsx", "src/web/game/quest.tsx", "src/web/game/board.tsx",
    "src/schedule-recovery.ts", "src/thread-pending.ts", "src/parts.ts",
  ]) {
    const byQuest = dispatchTask(selected, task, { ...small, files: [path] })
    const byTask = dispatchTask(selected, { ...task, files: [path] }, small)
    for (const result of [byQuest, byTask]) assert("model" in result && result.model === strong, path)
    const explicit = dispatchTask(selected, { ...task, files: [path] }, { ...small, own: { party: cheap } })
    assert("model" in explicit && explicit.model === cheap, path)
  }
  const stale = { ...selected, teach: [{ ...card, model: stalePro }], allowed: { party: [cheap, stalePro] } }
  assert("wait" in dispatchTask(stale, task, small))
  const chosenParty = dispatchTask({ ...p, models: { ...p.models, party: cheap } }, task, q)
  assert("model" in chosenParty && chosenParty.model === cheap, JSON.stringify(chosenParty))
  assert.deepEqual(pick({ ...p, models: { ...p.models, leader: cheap, helper: cheap, god: cheap } }, "leader"), { model: cheap })
  assert.deepEqual(pick({ ...p, models: { ...p.models, helper: cheap } }, "helper"), { model: cheap })
  assert("wait" in pick({ ...p, models: { ...p.models, party: "openrouter/deepseek/deepseek-v4.1-flash" } }, "party"))
  const override = dispatchTask(selected, task, { ...small, own: { party: astra } })
  assert("model" in override && override.model === astra)
  const roles = { ...p, allowed: { party: [cheap, astra], leader: [cheap, astra], helper: [cheap, astra], judge: [cheap, astra] } }
  for (const tier of ["party", "leader", "helper", "judge"] as const)
    assert.deepEqual(pick(roles, tier), { model: strong })
  const repair = dispatchTask(roles, { ...task, role: "repair", limitAlternative: astra }, q)
  assert("model" in repair && repair.model === strong)
  spent(strong, "429")
  for (const tier of ["party", "leader", "helper", "judge"] as const)
    assert.deepEqual(pick(roles, tier), { model: tier === "judge" ? cheap : astra })
  const fallback = dispatchTask(roles, task, small)
  assert("model" in fallback && fallback.model === astra && fallback.stands?.why === "limit" && fallback.modelWhy?.includes(strong))
  assert("wait" in dispatchTask(p, task, small))
  clearLimits()
  const back = dispatchTask(roles, task, small)
  assert("model" in back && back.model === strong && !back.stands)
  const configured = { ...p, teach: workerRules, models: { ...p.models, party: astra, judge: m.flash },
    allowed: { party: [m.flash, m.helium, m.neon] } }
  const planned = (rule: unknown, files = ["src/format.ts"]) =>
    readTasks([{ ...task, n: 1, files, model: "untrusted/model", rule }], configured)[0]!
  const routed = (project: Project, part: ReturnType<typeof planned>, quest = q) => {
    const result = dispatchTask(project, part, quest)
    assert("model" in result, JSON.stringify(result))
    return result
  }
  for (const [i, expected] of [m.flash, m.helium, m.neon, astra].entries()) {
    const part = planned("R" + (i + 1))
    const actual = routed(configured, part, { ...q, files: ["src/auth.ts", ...part.files] })
    assert.equal(actual.model, expected)
    assert.equal(actual.rule?.id, workerRules[i]!.id)
    assert.equal(actual.modelSource, "rule")
    assert.equal(routed({ ...configured, teach: [...workerRules].reverse() }, part).model, expected)
    const preview = readTryOutcome(configured, "", JSON.stringify({ parts: [{ what: "Edit", rule: i + 1, files: part.files }] }))
    assert(preview.kind === "done" && preview.parts[0]?.model === expected)
  }
  for (const part of [planned("R1", []), planned("R1", ["src/auth.ts"]), planned("R5"), planned("R50"), planned(m.flash)])
    assert.equal(routed(configured, part).model, astra)
  assert.equal(routed({ ...configured, teach: [] }, planned("R2")).model, astra)
  assert.equal(routed({ ...configured, allowed: {} }, planned("R2")).model, astra)
  assert.equal(routed(configured, planned("R1"), { ...q, own: { party: m.neon } }).model, m.neon)
  assert.equal(routed(configured, planned("R2"), small).model, m.flash)
  assert.equal(routed(configured, { ...planned("R1"), role: "scout" }).model, astra)
  assert.deepEqual(pick(configured, "party", { wanted: m.flash }), { model: m.flash })
  spent(m.flash, "429")
  assert.equal(routed(configured, planned("R1")).stands?.why, "limit")
  assert("wait" in pick(configured, "judge"))
  clearLimits()
  console.log("Four planned routes match Teach, including permission, path, override and Flash limit checks.")
  console.log("Role choices, everyday opt-in, Teach, server availability and provider limits agree.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
