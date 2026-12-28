import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { BALANCED } from "../../src/model-sets.ts"
import type { Message } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-pause-evidence-")
process.env.ICHOR_HOME = home
process.env.ICHOR_DEV = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { get, save } = await import("../../src/store.ts")
  const { apply } = await import("../../src/god.ts")
  const { ownerWish } = await import("../owner-fixture.ts")
  const { revokeReceipt } = await import("../../src/owner-action.ts")
  const p = save("project", { id: "p", name: "Chat", branch: "main", url: "https://example.invalid/repo",
    push: "ask", rule: "any", servers: [], models: BALANCED })
  const q = save("quest", { id: "q", n: 1, project: p.id, title: "Send", goal: "Check Send", state: "working", round: 1, at: 1 })
  const current = () => get("quest", q.id)!
  const run = { started: Date.now(), server: "local", thread: "test", link: "", model: p.models.god }
  const steer = (m: Message, action: string) => {
    apply(p, [m], { notes: [{ id: m.id, became: "steer", quest: q.n }],
      steer: [{ do: action, note: m.id, quest: q.n }] }, run)
  }
  const status = ownerWish(p, { text: "Is Q1 first in line?" })
  apply(p, [status], { notes: [{ id: status.id, became: "answer" }], reply: "No.",
    steer: [{ quest: q.n, do: "first", note: status.id }] }, run)
  assert.equal(current().first, undefined, "An answer cannot reorder the queue")
  assert.equal(get("message", status.id)?.became?.kind, "answer")
  const commands: Message[] = []
  for (const [action, before, after] of [["pause", "working", "paused"], ["resume", "paused", "working"]] as const) {
    const text = action === "pause" ? "Is Q1 paused? Do not change anything." : "When can Q1 resume?"
    const command = action + " Q1"
    for (const became of ["answer", "dropped"]) {
      const m = ownerWish(p, { text })
      assert.ok(m.ownerAction)
      apply(p, [m], { notes: [{ id: m.id, became, why: "No changes." }], reply: "No changes.",
        steer: [{ quest: q.n, do: action, ...(became === "answer" && { note: m.id }) }] }, run)
      assert.equal(get("message", m.id)?.became?.kind, became)
      assert.equal(current().state, before, text)
    }
    for (const mode of ["question", "revoked", "stale"]) {
      const m = ownerWish(p, { text: mode === "question" ? text : command })
      if (mode === "revoked") revokeReceipt(m.ownerAction!)
      if (mode === "stale") save("quest", { ...current(), round: current().round + 1 })
      steer(m, action)
      assert.equal(get("message", m.id)?.became?.kind, "answer", mode)
      assert.equal(current().state, before, mode)
    }
    const m = ownerWish(p, { text: command })
    commands.push(m)
    steer(m, action)
    assert.equal(current().state, after)
    assert.equal(get("message", m.id)?.became?.kind, "steer")
    console.log(action, before, "→", current().state, "only on a current, explicit request")
  }
  steer(commands[0]!, "pause")
  assert.equal(current().state, "working")
  assert.deepEqual(current().events?.flatMap(e => e.decision ? [e.decision.action] : []), ["pause", "resume"])
  console.log("Replaying the original pause after resume leaves work running with two decisions.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
