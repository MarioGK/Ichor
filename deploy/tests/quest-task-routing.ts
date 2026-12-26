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
  console.log("Plans retain assessments, current paths protect retries, and old tasks respect settings.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
