import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Project, Quest, Run } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-intent-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, save, get } = await import("../../src/store.ts")
  const { apply, wish } = await import("../../src/god.ts")
  const { tick, act } = await import("../../src/quests.ts")
  const p = save("project", { id: "p", name: "City", branch: "main", url: "https://example.invalid/p", push: "ask", models: {} } as Project)
  const q = save("quest", { project: "p", id: "q", title: "Export", goal: "Export", n: 1, at: 1,
    state: "delivered", ended: Date.now(), round: 1, cleaned: true, cleanup: { at: 1, tries: 1, left: [] },
    findings: [{ n: 1, text: "Add another download format to src/export.ts", weight: "later", rounds: [1], open: true }],
  } as Quest)
  tick()
  assert.equal(all("quest").length, 1, "Optional Angel findings must wait for an explicit request")
  const answer = wish(p, { text: "How does export work?" })
  const run = { started: Date.now(), thread: "t", server: "s" } as Run
  apply(p, [answer], { notes: [{ id: answer.id, became: "answer" }], reply: "It exports text.",
    quests: [{ title: "Surprise", goal: "Add PDF", notes: [answer.id] }] }, run)
  assert.equal(get("message", answer.id)?.became?.kind, "answer")
  const m = wish(p, { text: "Add CSV" })
  apply(p, [m], { notes: [{ id: m.id, became: "quest" }], quests: [
    { title: "Wrong note", goal: "Other", notes: ["not-in-turn"] },
    { title: "CSV", goal: "Add CSV", notes: [m.id] },
    { title: "Bonus", goal: "Add charts", notes: [m.id] },
  ] }, run)
  assert.deepEqual(all("quest").map(o => o.title), ["Export", "CSV"])
  const status = wish(p, { text: "Status Q1?" })
  assert.equal(status.note, "done")
  assert.equal(status.became?.kind, "answer")
  assert.ok(all("message").some(o => o.from === "god" && o.text.includes("Export")))
  assert.equal(wish(p, { text: "Status Q1? Also add search." }).note, "open")
  assert.equal(wish(p, { text: "Status Q1?", about: q.id }).note, "open")
  act(q, "later")
  act(q, "later")
  assert.equal(all("quest").length, 3)
  console.log("No unsolicited quests. One explicit follow-up. Status answered without a model.")
} finally { rmSync(home, { recursive: true, force: true }) }
