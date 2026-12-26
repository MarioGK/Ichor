/** Compare the ordinary picker and dispatch on the same fixed sample. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project } from "../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "routing-share-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
try {
  const { pick } = await import("../src/models.ts")
  const { routeTask } = await import("../src/task-routing.ts")
  const strong = "codex/gpt-6.3-astra", cheap = "opencode/deepseek/deepseek-v4-flash"
  const samples = [
    { small: true, files: ["copy.txt"] },
    { small: true, files: ["style.css"] },
    { small: true, files: ["src/access.ts"] },
    { small: false, files: ["src/quests.ts"] },
  ]
  for (const party of [strong, cheap]) {
    const p = { models: { party }, allowed: { party: [cheap, strong] } } as Project
    const count = (choices: ReturnType<typeof pick>[]) => choices.filter(c => {
      assert("model" in c)
      return c.model === strong
    }).length
    const before = count(samples.map(() => pick(p, "party")))
    const after = count(samples.map(q => routeTask(p, { title: "Sample", brief: "", files: q.files }, q)))
    assert.deepEqual([before, after], party === strong ? [4, 4] : [0, 2])
    console.log(`${party} selected. Strong builder on ${before}/4 before and ${after}/4 after.`)
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
