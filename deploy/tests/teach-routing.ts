import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "teach-routing-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
try {
  const { routeTask } = await import("../../src/task-routing.ts")
  const party = "codex/gpt-6.3-astra", cheap = "opencode/deepseek/deepseek-v4-flash"
  const p = { models: { party }, allowed: { party: [cheap] } } as Project
  const rule = { id: "r", name: "Copy", for: "Text changes" }
  const t = { title: "Copy", brief: "Text changes", model: cheap, rule }
  const choice = routeTask(p, t, { small: true })
  assert("model" in choice && choice.model === party && !choice.rule)
  const selected = routeTask({ ...p, models: { ...p.models, party: cheap } }, t, { small: true })
  assert("model" in selected && selected.model === cheap && selected.rule === rule)
  console.log("Teach suggestions respect the chosen model.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
