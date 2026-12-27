/** A completed repair supplied proof commands as strings. Never execute or silently drop them. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
const home = mkdtempSync("/tmp/ichor-repair-proof-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { byAgent } = await import("../../src/servers.ts")
  const { save, get } = await import("../../src/store.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const model = "codex/test"
  const models = { god: model, leader: model, party: model, judge: model, helper: model }
  const p = save("project", { id: "p", name: "Demo", branch: "main", url: "", servers: [], rule: "any", push: "ask", models })
  const q = save("quest", { id: "q", n: 86, title: "Test", goal: "Prove", at: 1, round: 2, project: p.id, state: "working" })
  const worker = save("server", { id: "one", ssh: "worker.invalid", on: true })
  const marker = "private-command"
  const valid = { run: "true" }
  for (const [i,proof] of [[marker, "second"], [valid, marker], [valid, {page:"a",run:marker}], marker, Array(7).fill(valid)].entries()) {
    const id = "t" + i
    const run = { server: worker.id, thread: id, branch: "ichor/q86-3-old", link: "", model, started: Date.now() }
    const t = save("task", { id, n: 3, quest: q.id, state: "running", title: "Verify", brief: "Check", role: "repair",
      tries: 2, after: [], run })
    const text = JSON.stringify({ done: true, summary: "Added two checks", proof })
    byAgent.run = async (_, script) => {
      assert.match(script, /thread show/)
      return { ok: true, out: JSON.stringify({ thread: { threadId: id, status: "completed", runCount: 1, latestRunId: "last",
        updatedAt: new Date().toISOString() }, messages: [{ role: "assistant", runId: "last", text }] }), err: "" }
    }
    await taskStep(q.id,t.id)
    const next = get("task",id)!
    assert.match(next.why ?? "", /proof.*objects/)
    assert.equal(next.state, "stuck")
    assert.equal(next.commit, undefined)
    assert.ok(!next.why!.includes(marker))
  }
  console.log("Malformed, mixed and excessive repair proofs requested correction before Git or execution.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
