import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Project, Quest, Question, Run } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-god-delete-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, save, get, listen } = await import("../../src/store.ts")
  const { apply, wish } = await import("../../src/god.ts")
  const { ownerWish, ownerAnswer, testOwnerSession } = await import("../owner-fixture.ts")
  const { ensureQuestionMessage, setAnswerHandler } = await import("../../src/ask.ts")
  const { fallbackAbout } = await import("../../src/god/notes.ts")
  const { orders } = await import("../../src/orders/quest.ts")
  const { runWithOwnerSocket } = await import("../../src/owner-action.ts")
  const { orders: chat } = await import("../../src/orders/say.ts")
  const me = testOwnerSession()
  const p = save("project", { id: "city", name: "City", branch: "main", url: "https://example.invalid/p", push: "ask", models: {} } as Project)
  const run = { started: Date.now(), thread: "t", server: "s" } as Run
  const make = (n: number) => save("quest", {
    id: "quest-" + n, n, project: p.id, title: "Export", goal: "Export", by: me.id,
    at: 1, state: "planning", round: 1, events: [], questions: [{
      id: "decision-" + n, n: 1, who: "leader", server: "s", thread: "lead", at: 2,
      state: "open", kind: "asked", about: "other", parts: [{ text: "Replace the saved defaults?", choices: [] }],
    } satisfies Question],
  } as Quest)
  const gone: string[] = [], replanned: string[] = [], delivered: string[] = []
  setAnswerHandler(id => delivered.push(id))
  listen(c => {
    if (c.kind !== "quest") return
    if ("gone" in c) gone.push(c.gone)
    else if (c.doc.better?.length || c.doc.events?.some(e => e.what === "added" || e.what === "again")) replanned.push(c.doc.id)
  })

  function compete(q: Quest, m: Message, classify = true) {
    const a = {
      reply: "I restarted planning.", notes: [{ id: m.id, became: "steer", quest: q.n }, { id: m.id, became: "quest" }],
      answer: [{ question: q.questions![0]!.id, note: m.id }],
      steer: [...(classify ? [{ quest: q.n, do: "delete", note: m.id.slice(-6) }] : []),
        { quest: q.n, do: "add", note: m.id, text: m.text }, { quest: q.n, do: "again", note: m.id }],
      quests: [{ title: "Restart", goal: "Plan again", notes: [m.id] }],
    }
    apply(p, [m], a, run)
    apply(p, [m], a, run)
    assert.equal(get("message", m.id)?.note, "done")
    assert.equal(fallbackAbout(p, m), false)
    assert.equal(all("message").some(x => x.text === a.reply), false)
  }

  const other = make(1)
  const direct = make(2)
  const text = "Please delete quest #2."
  await runWithOwnerSocket(me, "say", { project: p.id, text }, () => chat.say({ project: p.id, text }, me))
  const note = all("message").find(x => x.text === text)!
  compete(direct, note)
  assert.equal(get("quest", direct.id), undefined, "owner chat must delete before add, answer or retry")
  assert.equal(all("message").filter(x => x.text === "Deleted quest 2.").length, 1)

  const q = make(3)
  const ask = save("message", { id: "confirm", from: "god", project: p.id, at: Date.now(), asks: true,
    text: "Delete quest 3 or keep it as a cancelled record?", answers: ["Delete it", "Keep it"] })
  const re = { from: "god" as const, message: ask.id, text: ask.text }
  compete(q, ownerWish(p, { text: "Delete it", re }), false)
  assert.equal(get("quest", q.id), undefined, "even an add-only classification must honor the confirmed reply")

  const rejection = "No, keep the way it is and reject and delete this quest"
  const rejected = make(4)
  const id = rejected.questions![0]!.id
  assert.ok(ownerAnswer(rejected.id, id, rejection).ok)
  assert.equal(ownerAnswer(rejected.id, id, rejection).ok, false)
  const viaChat = make(5)
  const card = ensureQuestionMessage(viaChat, viaChat.questions![0]!)!
  compete(viaChat, ownerWish(p, { text: rejection, re: { ...re, message: card.id, quest: viaChat.id, text: card.text } }))
  assert.deepEqual(gone, [direct.id, q.id, rejected.id, viaChat.id])
  assert.deepEqual(delivered, [], "no answer went back to a planner")
  assert.deepEqual(replanned, [])
  assert.deepEqual(all("quest"), [other], "no replacement or follow-up")

  for (const words of ["Delete quest 1 or 6", "Delete this quest", "Delete it", "Do not delete quest 1",
    '> Delete quest 1', 'The agent said “delete quest 1”', 'If approved, delete quest 1', 'Yes']) {
    compete(other, ownerWish(p, { text: words }))
  }
  compete(other, wish(p, { text: "Delete quest 1", by: "owner" }))
  compete(other, wish(p, { text: "Delete quest 1", by: "member" }))
  const tampered = ownerWish(p, { text: "Leave it alone" })
  compete(other, save("message", { ...tampered, text: "Delete quest 1" }))
  const unrelated = save("message", { ...ask, id: "file", text: "Delete the temporary file?", at: Date.now() })
  compete(other, ownerWish(p, { text: "Delete it", re: { ...re, message: unrelated.id } }))
  const stale = save("message", { ...ask, id: "old", text: "Delete quest 1?", at: Date.now() - 100 })
  ownerWish(p, { text: "Keep it", re: { ...re, message: stale.id } })
  compete(other, ownerWish(p, { text: "Delete it", re: { ...re, message: stale.id } }))
  assert.deepEqual(get("quest", other.id), other)
  assert.deepEqual(replanned, [])
  assert.deepEqual(delivered, [])

  const mismatch = make(6)
  const wrong = ownerWish(p, { text: "Delete quest 6" })
  compete(other, wrong)
  assert.match(get("message", "delete-" + wrong.id)!.text, /Nothing deleted/)
  assert.deepEqual(get("quest", mismatch.id), mismatch)
  const timedOut = ownerWish(p, { text: "Delete this quest", about: mismatch.id })
  assert.equal(fallbackAbout(p, timedOut), true)
  assert.equal(fallbackAbout(p, timedOut), false)
  assert.equal(get("quest", mismatch.id), undefined)
  assert.deepEqual(replanned, [])

  const plain = make(7)
  assert.ok(ownerAnswer(plain.id, plain.questions![0]!.id, "Delete it").ok)
  assert.deepEqual(delivered, [plain.id], "an unrelated answer still reaches the agent")
  orders.quest({ id: other.id, what: "stop", rejectState: other.state }, me)
  assert.equal(get("quest", other.id)?.state, "stopped", "ordinary rejection keeps the record")
  assert.deepEqual(all("quest").map(x => x.n), [1, 7])
  console.log("Owner deletion, confirmation, rejection and replay left no replacement plan. Unrelated answers and ordinary rejection survived.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
