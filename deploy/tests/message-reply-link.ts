import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Project, Run } from "../../src/types.ts"
import { messageProgress } from "../../src/web/game/chat/message-progress.ts"

const home = mkdtempSync("/tmp/ichor-message-reply-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save, savePeople } = await import("../../src/store.ts")
  const { apply, wish } = await import("../../src/god.ts")
  const { applyStep } = await import("../../src/god/apply.ts")
  const { member } = await import("../../src/member.ts")
  const { ownerWish } = await import("../owner-fixture.ts")
  const p = save("project", { id: "city", name: "City", url: "https://example.invalid/city", branch: "main", models: {} } as Project)
  const run: Run = { started: Date.now(), server: "", thread: "chat", link: "", model: "" }
  const send = (text: string) => ownerWish(p, { text })
  const answer = (m: Message) => ({ id: m.id, became: "answer" })
  const current = (m: Message) => get("message", m.id)!
  const linked = (m: Message) => {
    const result = current(m).became
    assert.equal(result?.kind, "answer")
    assert.ok(result?.replyId)
    const reply = get("message", result.replyId)
    assert.ok(reply && reply.from === "god" && reply.project === p.id)
    return reply
  }

  const work = send("Build an Export button and an Import button.")
  const question = send("Where are downloads?")
  const second = send("Where are uploads?")
  const dropped = send("Ignore this.")
  const waiting = send("What about storage?")
  const batch = [work, question, second, dropped, waiting]
  const response = {
    reply: "Both are under Files.",
    notes: [{ id: work.id, became: "quest" }, answer(question), answer(second), { id: dropped.id, became: "dropped", why: "Withdrawn" }],
    quests: ["Export button", "Import button"].map(title => ({ title, goal: title, notes: [work.id] })),
  }
  assert.deepEqual(apply(p, batch, response, run).map(m => m.id), [waiting.id])
  const reply = linked(question)
  assert.equal(reply.text, response.reply)
  assert.equal(linked(second).id, reply.id)
  assert.equal(current(work).became?.kind, "quest")
  assert.equal(current(work).became?.also?.length, 1)
  assert.equal(current(work).became?.replyId, undefined)
  assert.equal(current(dropped).became?.why, "Withdrawn")
  assert.equal(current(dropped).became?.replyId, undefined)
  assert.equal(current(waiting).became, undefined)
  const before = batch.map(current)
  apply(p, batch, response, run)
  assert.deepEqual(batch.map(current), before)
  assert.deepEqual(all("message").filter(m => m.from === "god" && m.turn === run.started).map(m => m.id), [reply.id])
  assert.equal(all("quest").length, 2)
  const rows = messageProgress({
    project: p, person: question.by, messages: [current(question), current(dropped), reply],
    quests: [], outbox: [], questionIds: [],
  })
  assert.equal(rows.find(row => row.id === question.id)?.reply?.id, reply.id)
  const withdrawn = rows.find(row => row.id === dropped.id)
  assert.equal(withdrawn?.stage, "dropped")
  assert.equal(withdrawn?.reply, undefined)
  assert.equal(withdrawn?.reason, "Withdrawn")

  const reminder = send("Remember to check downloads.")
  apply(p, [reminder], { todo: [{ text: "Check downloads" }], reply: "Added." }, run)
  assert.equal(linked(reminder).text, "Added.")
  const bad = send("Remember to check uploads.")
  apply(p, [bad], { todo: [{ text: "Check uploads" }], reply: "Added.", notes: [{ id: "missing", became: "answer" }] }, run)
  assert.equal(current(bad).note, "open")
  const silent = send("Remember to check storage.")
  apply(p, [silent], { todo: [{ text: "Check storage" }] }, run)
  assert.equal(current(silent).became?.kind, "answer")
  assert.equal(current(silent).became?.replyId, undefined)

  const guest = save("user", { id: "ana", role: "guest", name: "Ana", email: "ana@example.invalid", at: 1 })
  const other = save("user", { ...guest, id: "ben", name: "Ben", email: "ben@example.invalid" })
  const shared = savePeople(p.id, [guest.id, other.id], [])!
  const a = wish(shared, { by: guest.id, text: "Which format?" })
  const b = wish(shared, { by: other.id, text: "Which size?" })
  const step = applyStep(shared, [a, b], { notes: [answer(a)], read: ["formats.md"], reply: "Looking." }, run, true)
  assert.equal(step.follow?.kind, "read-refused")
  assert.equal(current(a).note, "open")
  assert.ok(!all("message").some(m => m.text === "Looking."))
  applyStep(shared, step.nextNotes, {
    notes: [answer(a), answer(b)], reply: "CSV or PDF?", asks: true, answers: ["CSV", "PDF"],
  }, { ...run, turn: step.turn }, true)
  const clarification = linked(a)
  assert.equal(clarification.asks, true)
  assert.equal(clarification.to, guest.id)
  assert.deepEqual(clarification.answers, ["CSV", "PDF"])
  assert.equal(current(b).became?.replyId, undefined)

  const refused = wish(shared, { by: guest.id, text: "Save the format." })
  apply(shared, [refused], { notes: [answer(refused)], reply: "Saved.", save: [{}] }, run)
  assert.equal(current(refused).became?.replyId, undefined)
  assert.ok(!all("message").some(m => m.text === "Saved."))

  const view = { me: guest, gods: new Set([p.id]), people: new Set([guest.id]) }
  const visible = () => member(view, "message", current(question)) as Message
  assert.equal(visible().became?.replyId, reply.id)
  const peer = save("project", { ...p, id: "peer", name: "Peer" })
  const restricted = save("message", { ...reply, other: peer.id })
  assert.equal(member(view, "message", restricted), undefined)
  assert.equal(visible().became?.kind, "answer")
  assert.ok(!JSON.stringify(visible()).includes(reply.id))
  view.gods.add(peer.id)
  assert.equal(visible().became?.replyId, reply.id)
  save("message", { ...reply, ownerOnly: true })
  assert.equal(visible().became?.replyId, undefined)
  assert.equal(linked(question).id, reply.id)
  console.log("Final answers, clarification, fallback, replay and member visibility passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
