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
  const question = wish(p, { text: "What did the last export do?" })
  apply(p, [question], {
    notes: [{ id: question.id, became: "answer" }], reply: "It exported text.",
    steer: [{ quest: q.n, do: "add", text: "Add another format" }],
  }, run)
  assert.deepEqual(all("quest").map(o => o.title), ["Export", "CSV"], "An answer cannot commission a follow-up through steer.add")

  // A late response can call a completed request a campaign with completely new titles.
  for (const original of [m, answer]) {
    apply(p, [original], {
      notes: [{ id: original.id, became: "quest" }],
      quests: ["Weekly reports", "Charts"].map(title => ({ title, goal: title, campaign: "Bonus", notes: [original.id] })),
    }, run)
    assert.deepEqual(all("quest").map(o => o.title), ["Export", "CSV"], "Closed requests must stay closed across replays")
  }
  for (const became of ["dropped", "answer"]) {
    const held = wish(p, { text: "Export a new CSV file" })
    const turn = { notes: [held.id], started: run.started, reads: 0, saveRetries: 0, done: {}, refused: [], asked: true,
      held: [{ title: "New file", goal: held.text, words: [held.text], notes: [held.id], near: 2 }] }
    apply(p, [held], { notes: [{ id: held.id, became, why: "No additional work." }], reply: "Understood." }, { ...run, turn })
    assert.equal(all("quest").length, 2, "A held request must respect a later " + became)
    assert.equal(get("message", held.id)?.became?.kind, became)
  }
  // A reply to one request says nothing about a possible duplicate in the same turn.
  {
    const held = wish(p, { text: "Export a new CSV file" })
    const other = wish(p, { text: "Where can I find downloads?" })
    const turn = { notes: [held.id, other.id], started: run.started, reads: 0, saveRetries: 0, done: {}, refused: [], asked: true,
      held: [{ title: "New file", goal: held.text, words: [held.text], notes: [held.id], near: 2 }] }
    apply(p, [held, other], { notes: [{ id: other.id, became: "answer" }], reply: "In Downloads." }, { ...run, turn })
    assert.equal(all("quest").length, 2, "An unrelated answer must not post a held duplicate")
    assert.equal(get("message", held.id)?.note, "open")
  }
  const multi = wish(p, { text: "Add XLSX and pause quest 2" })
  apply(p, [multi], { notes: [{ id: multi.id, became: "quest" }],
    quests: [{ title: "XLSX", goal: "Add XLSX", notes: [multi.id] }] }, run)
  const xlsx = all("quest").find(o => o.title === "XLSX")!
  const carried = { ...run, turn: { notes: [multi.id], started: run.started, reads: 1, saveRetries: 0,
    done: { quests: [{ n: xlsx.n, title: xlsx.title, notes: [multi.id] }] }, refused: [] } }
  apply(p, [multi], { notes: [{ id: multi.id, became: "steer", quest: 2 }], steer: [{ quest: 2, do: "pause" }] }, carried)
  assert.equal(all("quest").find(o => o.n === 2)?.state, "paused", "A distinct request in a continued turn must survive")
  apply(p, [multi], { notes: [{ id: multi.id, became: "quest" }],
    quests: [{ title: "Bonus", goal: "Charts", notes: [multi.id] }] }, carried)
  assert.equal(all("quest").length, 3, "A continued turn cannot invent new work")
  const status = wish(p, { text: "Status Q1?" })
  assert.equal(status.note, "done")
  assert.equal(status.became?.kind, "answer")
  assert.ok(all("message").some(o => o.from === "god" && o.text.includes("Export")))
  assert.equal(wish(p, { text: "Status Q1? Also add search." }).note, "open")
  assert.equal(wish(p, { text: "Status Q1?", about: q.id }).note, "open")
  act(q, "later")
  act(q, "later")
  assert.equal(all("quest").length, 4)
  const header = wish(p, { text: "Repair the login header alignment" })
  apply(p, [header], { notes: [{ id: header.id, became: "quest" }],
    quests: [{ title: "Repair header alignment", goal: header.text, notes: [header.id] }] }, run)
  const original = all("quest").find(q => q.title === "Repair header alignment")!
  const retry = { ...run, turn: { notes: [header.id], started: run.started, reads: 1, saveRetries: 0,
    done: { quests: [{ n: original.n, title: original.title, notes: [header.id] }] }, refused: [] } }
  apply(p, [header], { notes: [{ id: header.id, became: "quest" }],
    quests: [{ title: "login", goal: "Change login", notes: [header.id] }] }, retry)
  assert.equal(all("quest").length, 5, "A word from a closed note cannot authorize a replay")
  const pair = wish(p, { text: "Save a draft and send a receipt" })
  apply(p, [pair], { notes: [{ id: pair.id, became: "quest" }],
    quests: [{ title: "Save a draft", goal: "Save a draft", notes: [pair.id] }] }, run)
  const draft = all("quest").find(q => q.title === "Save a draft")!
  const continued = { ...run, turn: { notes: [pair.id], started: run.started, reads: 1, saveRetries: 0,
    done: { quests: [{ n: draft.n, title: draft.title, notes: [pair.id] }] }, refused: [] } }
  apply(p, [pair], { notes: [{ id: pair.id, became: "quest" }],
    quests: [{ title: "Send a receipt", goal: "Send a receipt", notes: [pair.id] }] }, continued)
  assert.equal(all("quest").filter(q => q.title === "Send a receipt").length, 1, "Keep distinct explicit requests")
  console.log("No unsolicited quests. One explicit follow-up. Status answered without a model.")
} finally { rmSync(home, { recursive: true, force: true }) }
