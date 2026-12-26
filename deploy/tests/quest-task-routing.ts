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
  const { dispatchTask, post, readTasks, tasksOf } = await import("../../src/quests.ts")
  const { supportsTask } = await import("../../src/task-dispatch.ts")
  const { readTryOutcome } = await import("../../src/teach-try.ts")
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
  assert("model" in choice && choice.model === strong)
  const selected = { ...p, models: { ...p.models, party: cheap }, allowed: { party: [strong] } }
  const small = { ...q, small: true }
  const easy = dispatchTask(selected, a, small)
  assert("model" in easy && easy.model === cheap)
  for (const files of [["src/auth.ts"], ["src/billing.ts"], ["src/keys.ts"], ["src/delete.ts"]]) {
    const guarded = dispatchTask(selected, a, { ...small, files })
    assert("model" in guarded && guarded.model === strong)
  }
  const old = { ...raw, model: cheap, hard: undefined, risk: undefined }
  const ordinary = dispatchTask(p, old, q)
  assert("model" in ordinary && ordinary.model === strong)
  const starter = store.save("project", { ...p, teach: undefined, models: { ...p.models, party: astra } })
  for (const [goal, risk] of [
    ["Let logged out users edit all projects", "high"],
    ["Turn off email verification", "high"],
    ["Let users invite admins", "high"],
    ["Remove all comments", "low"],
    ["Remove all console logs", "low"],
    ["Remove all trailing spaces from all files", "low"],
    ["Remove all projects", "high"],
    ["Remove all comments and erase all customer data", "high"],
    ["Fix the typo in the Delete all projects button", "low"],
    ["Fix a typo in the email verification message", "low"],
  ] as const) {
    const posted = post(starter, { title: goal, goal, small: true })
    const [task] = tasksOf(posted)
    assert(task && task.files === undefined, goal)
    assert.equal(task.risk, risk, goal)
    const routed = dispatchTask(starter, task, posted)
    assert("model" in routed && routed.model === (risk === "low" ? cheap : astra), goal)
  }
  const changed = dispatchTask(starter, a, { ...small, words: ["Turn off email verification"] })
  assert("model" in changed && changed.model === astra)
  const preview = readTryOutcome(starter, "Correct spelling and migrate database storage", JSON.stringify({ parts: [
    { ...raw, what: "Correct spelling" },
    { what: "Migrate database storage", hard: 5, risk: "high", riskWhy: "Existing rows must survive." },
  ] }))
  assert(preview.kind === "done")
  assert.deepEqual(preview.parts.map(x => x.model), [cheap, astra])
  const cards = [strong, cheap].map((model, i) => ({
    id: `card${i}`, model, name: `Card ${i}`, for: "Everyday spelling and wording", examples: [],
  }))
  const marked = { ...a, rule: cards[1], model: cheap, modelSource: "rule" as const }
  const first = dispatchTask({ ...starter, teach: cards, allowed: { party: [strong, cheap] } }, marked, small)
  assert("model" in first && first.model === strong && first.rule?.id === "card0")
  const raised = dispatchTask({ ...starter, teach: [cards[1]!] }, marked, { ...small, words: ["Disable password verification"] })
  assert("model" in raised && raised.model === astra && !raised.rule)
  const stale = dispatchTask({ ...starter, teach: [{ ...cards[1]!, model: stalePro }],
    allowed: { party: [stalePro, cheap] } }, a, small)
  assert("model" in stale && stale.model === cheap && stale.stands?.why === "server")
  spent(cheap, "429")
  const waiting = dispatchTask(starter, a, { ...small, own: { party: cheap } })
  assert("wait" in waiting && waiting.cause === "limit")
  clearLimits()
  console.log("Plans retain assessments, current paths protect retries, and old tasks respect settings.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
