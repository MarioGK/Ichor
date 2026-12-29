import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Project, Quest, Task } from "../../src/types.ts"
const home = mkdtempSync("/tmp/ichor-backoff-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, get, all } = await import("../../src/store.ts")
  const { stuckTick } = await import("../../src/stuck.ts")
  const { mergedPlan } = await import("../../src/merged-checks.ts")
  const { collectQuestProofs, mergeQuestProofs } = await import("../../src/proving.ts")
  const { deliveryChecks } = await import("../../src/engine/after-delivery.ts")
  const p = save("project", { id: "p", url: "https://github.com/MarioGK/Ichor", branch: "main", name: "Test", models: {} } as Project)
  const q = save("quest", { id: "q", project: "p", title: "Run", goal: "Run", state: "stuck", round: 1,
    why: "fetch failed: ECONNRESET", at: 1, n: 1 } as Quest)
  stuckTick(q)
  const later = get("quest", q.id)!
  assert.equal(later.help?.state, "waiting")
  assert.equal(later.help?.total, 1)
  assert.equal(all("message").length, 0)
  stuckTick(save("quest", { ...later, help: { ...later.help!, until: 1 } }))
  assert.equal(get("quest", q.id)?.state, "planning")
  const { reconnect } = await import("../../src/recovery.ts")
  const looking = { ...later.help!, state: "looking" as const }
  assert.equal(reconnect(q, looking), undefined)
  const first = { ...looking, total: 0 }
  assert.equal(reconnect({ ...q, why: "ECONNRESET during authorization" }, first), undefined)
  assert.equal(reconnect({ ...q, questions: [{ state: "open" }] } as Quest, first), undefined)
  assert.equal(reconnect(q, { ...first, mustAsk: true }), undefined)
  stuckTick(save("quest", { ...q, help: undefined, why: "Permission denied" }))
  assert.equal(get("quest", q.id)?.help?.state, "looking")
  assert.equal(all("message").length, 1)
  console.log("A dropped connection resumes once without a God turn. Permission failures stay protected.")

  const task = { n: 1, state: "done", prove: [{ run: "bun focused.ts" }, { run: "bun run check" }] } as Task
  const plan = () => collectQuestProofs([task])
  for (const landing of [false, true]) {
    const checks = ["bun run check"]
    const startup = "bun deploy/starts.ts"
    const coverage = "bun deploy/tests/admin-coverage.ts"
    const current = mergedPlan(plan(), startup, landing, checks, undefined, "bun deploy/check.ts", true)
    assert.deepEqual(current.runWants.map(w => w.run), landing ? [startup, coverage] : [startup, "bun focused.ts", coverage])
    assert.equal(deliveryChecks(p, "new", mergeQuestProofs(current))?.run.run, "bun run check")
    for (const scope of [mergedPlan(plan(), undefined, landing, checks), mergedPlan(plan(), startup, landing, checks)]) {
      assert.ok(scope.runWants.some(w => w.run === "bun run check"))
    }
  }
  console.log("Ichor startup and targeted checks stay in front. The full suite is queued on delivery. Other repositories retain their gates.")
} finally { rmSync(home, { recursive: true, force: true }) }
