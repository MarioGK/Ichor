import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "routing-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
try {
  const { routeTask, routeAngel } = await import("../../src/task-routing.ts")
  const { spent, clearLimits } = await import("../../src/models.ts")
  const party = "codex/gpt-6.3-astra", other = "claudeAgent/claude-opus-5-6"
  const cheap = "opencode/deepseek/deepseek-v4-flash"
  const p = { models: { party, judge: party }, allowed: { party: [cheap, other], judge: [other] }, fallback: "ask" } as Project
  const task = { title: "A", brief: "B" }
  const q = { small: true, own: { judge: party }, instead: { judge: other, party: other } }
  const decide = () => routeTask(p, task, q)
  assert.deepEqual(routeAngel(p, q, [party]), { model: party })
  for (const fallback of ["auto", undefined] as const)
    assert.deepEqual(routeAngel({ ...p, fallback }, {}, [party]), { model: party })
  const weak = routeAngel(p, { own: { judge: cheap } }, [cheap])
  assert("wait" in weak && weak.owner)
  const first = decide()
  assert("model" in first && first.model === party)
  spent(party)
  assert.deepEqual(routeAngel(p, q, [party]), { model: other })
  const sonnet = "claudeAgent/claude-sonnet-5-6"
  const auto = { ...p, fallback: "auto" as const, allowed: { judge: [cheap, other, sonnet] } }
  assert.deepEqual(routeAngel(auto, {}, [other + ":medium"]), { model: sonnet })
  assert.deepEqual(routeAngel(auto, q, [other]), { model: other })
  const next = decide()
  assert("model" in next && next.model === other)
  clearLimits()
  const selected = { ...p, models: { ...p.models, party: cheap } }
  const small = routeTask(selected, task, q)
  assert("model" in small && small.model === cheap)
  const risky = routeTask(selected, { ...task, files: ["src/access.ts"] }, q)
  assert("model" in risky && risky.model === other)
  const blocked = routeTask({ ...selected, allowed: {} }, { ...task, files: ["src/money.ts"] }, q)
  assert("wait" in blocked && blocked.owner)
  console.log("The chosen models stay until a real limit, including a shared builder and Angel.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
