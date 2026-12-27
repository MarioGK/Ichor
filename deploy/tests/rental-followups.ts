/** The only transport is an in-process worker. Exercise the real message and stop paths. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Run, Server } from "../../src/types.ts"
const home = mkdtempSync("/tmp/ichor-followups-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { wanted } = await import("../../src/agent37.ts")
  const t3 = await import("../../src/t3.ts")
  const s: Server = { id: "worker", ssh: "worker.invalid", on: true,
    rented: { state: "awake", instance: "one", project: "demo", made: 1 } }
  save("server", s)
  const r: Run = { server: s.id, thread: "task", started: Date.now(), model: "codex/test", link: "", branch: "ichor/q7-2-abc" }
  const id = "task:ordinal:1"
  const row = { threadId: r.thread, branch: r.branch, status: "running", activeRunId: id,
    pendingRequestCount: 0, runCount: 1, link: "", updatedAt: new Date().toISOString() }
  let change = {}, sent = 0, settled = 0, interrupted = 0, deny = true
  const reply = (out: string) => ({ ok: true, out, err: "" })
  byAgent.run = async (_, script, env, input) => {
    if (script.includes("thread show")) return reply(JSON.stringify({ thread: { ...row, ...change },
      messages: [{ role: "user", text: "work", runId: id }] }))
    if (script.includes("thread send")) sent++
    else if (script.includes("thread settle")) settled++
    else if (script.includes("t3_thread_interrupt")) {
      interrupted++
      assert.equal(JSON.parse(input).threadId, r.thread)
      assert.equal(JSON.parse(input).runId, id)
      if (deny) return { ok: false, out: "@err runtime_mode_escalation_denied", err: "" }
      change = { status: "interrupted", activeRunId: null }
      return reply('@ichor-mcp-ok {"ok":true}')
    } else throw Error(script.slice(-100))
    return reply("{}")
  }
  t3.stopTiming.waitMs = 100
  t3.stopTiming.pollMs = 1
  let result: { ok: boolean; why?: string } | undefined
  const stop = () => t3.stop(r, v => { result = v })
  await stop()
  assert.equal(sent, 0, "A quota-blocked task must never receive a queued STOP")
  assert.equal(interrupted, 1)
  assert.equal(result?.ok, false)
  assert.equal(settled, 0)
  for (change of [{ runCount: 2 }, { queuedMessageCount: 1 }, { activeRunId: null }, { branch: "other" },
      { pendingRequestCount: 1 }, { pendingApprovalCount: 1 }]) {
    await stop()
    assert.equal(interrupted, 1)
    assert.equal(settled, 0)
    assert.equal(sent, 0)
  }
  deny = false
  change = {}
  await stop()
  await Bun.sleep(20)
  assert.equal(interrupted, 2)
  assert.equal(sent, 0)
  assert.equal(settled, 1)
  change = { status: "failed", runCount: 2, activeRunId: null }
  await stop()
  assert.equal(settled, 1, "A failed run may have an unreported queued follow-up")
  console.log("One targeted interruption after refusal. No STOP message, ambiguous interruption or early settlement.")
  for (change of [{}, { status: "failed" }, { status: "completed", activeRunId: null, pendingMessageCount: 1 },
      { status: "completed", activeRunId: null, runCount: 2 },
      { status: "completed", activeRunId: id }, { status: "completed", activeRunId: null, branch: "wrong" }]) {
    await assert.rejects(t3.send(r, "follow-up"), t3.SendCancelled)
  }
  assert.equal(sent, 0)
  change = { status: "completed", activeRunId: null }
  await t3.send(r, "follow-up")
  assert.equal(sent, 1)
  save("server", { ...s, on: false, rented: { ...s.rented!, state: "asleep" } })
  await stop()
  assert.equal(wanted.size, 0)
  console.log("Busy, failed and queued turns kept the follow-up. One quiet turn received it. No wake requested.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
