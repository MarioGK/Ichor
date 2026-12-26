/** Manual submissions must remain available without restarting background jobs. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Project } from "../../src/types.ts"
import { startIchor } from "../page-kit.ts"

const project = { id: "sample", name: "Sample", url: "https://example.invalid/sample", branch: "main",
  rule: "any" as const, servers: [], push: "alone" as const, models: { god: "m", leader: "m", party: "m", helper: "m", judge: "m" } }
const app = await startIchor({
  beforeStart(home) { writeFileSync(join(home, "manual-only"), "") },
  docs: [{ kind: "project", id: project.id, doc: { ...project,
    after: { commit: "abc", run: { run: "bun test" }, state: "waits", at: 1, on: { server: "old", since: 2 } },
  } }],
})
try {
  const headers = { authorization: "Bearer " + app.key, "content-type": "application/json" }
  const reply = await fetch(app.url + "/api/say", {
    method: "POST", headers, body: JSON.stringify({ project: project.id, text: "Please add CSV" }),
  })
  assert.equal(reply.status, 200, await reply.text())
  const health = await (await fetch(app.url + "/health")).json() as { manualOnly?: boolean; automationPaused?: boolean }
  assert.ok(!health.automationPaused)
  assert.equal(health.manualOnly, true)
  const persisted = app.ts.docs<Project>("project").find(p => p.id === project.id)
  assert.equal(persisted?.after?.commit, "abc")
  assert.equal(persisted?.after?.on, undefined, "A held check must not appear as running on a worker")
} finally { await app.close() }

const home = mkdtempSync("/tmp/ichor-manual-only-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  writeFileSync(join(home, "manual-only"), "")
  const { save, get } = await import("../../src/store.ts")
  const { landed, afterTick } = await import("../../src/engine/land.ts")
  const { busy } = await import("../../src/quests.ts")
  const { slowHelp, stuckHelp } = await import("../../src/stuck.ts")
  assert.equal(slowHelp.on, false)
  assert.equal(stuckHelp.on, false)
  const p = save("project", project)
  const { openNotes } = await import("../../src/god/shared.ts")
  const { runNow } = await import("../../src/schedules.ts")
  save("habit", { id: "manual", project: p.id, by: "owner", text: "Make a report", on: false,
    when: { every: 60, days: [1] }, tz: "UTC", at: 1 })
  save("message", { id: "pending", project: p.id, from: "you", by: "owner", text: "Old report",
    habit: "automatic", note: "open", at: 1 })
  assert.equal(openNotes(p).length, 0)
  runNow("habit:manual")
  assert.deepEqual(openNotes(p).map(m => m.text), ["Make a report"])
  assert.equal(get("message", "pending")?.note, "open")
  const q = save("quest", { id: "q1", n: 1, project: p.id, title: "Manual", goal: "CSV", state: "pushing", round: 1, at: 1,
    proofs: [{ id: "P1", what: { run: "bun run check" }, state: "waits" }] })
  landed(p, [q], "abc")
  assert.equal(get("project", p.id)?.after, undefined)
  const waiting = save("project", { ...p, after: { state: "waits", run: { run: "bun run check" }, commit: "abc", at: 1 } })
  afterTick(waiting)
  assert.ok(!busy.has("after sample"))
  assert.equal(get("project", p.id)?.after?.state, "waits")
  console.log("Manual request accepted. No automatic recovery, new check or restored check started.")
} finally { rmSync(home, { recursive: true, force: true }) }
