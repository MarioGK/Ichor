import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import type { Project, Run } from "../../src/types.ts"

const dir = mkdtempSync("/tmp/ichor-quest-chat-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = dir
process.env.ICHOR_EMPTY = "1"
process.env.ICHOR_TEST = "1"

try {
  const { save, get, all, openStore } = await import("../../src/store.ts")
  await openStore()
  const { privateTable } = await import("../../src/private-store.ts")
  const server = save("server", { id: "beta-gods", only: "gods", on: true, ssh: null,
    load: { online: true, at: Date.now(), cores: 8, freeGb: 24, totalGb: 32, diskGb: 100, load1: 0 } })
  privateTable("gods_home_ready").set(server.id + " p", { at: Date.now() })
  const model = "claudeAgent/x"
  const models = { god: model, leader: model, party: model, judge: model, helper: model }
  const p = save("project", { id: "p", name: "Chat", branch: "main", url: "https://example.invalid/p.git",
    rule: "any", servers: [], push: "ask", models, members: ["guest"] })
  const current = () => get("project", p.id)!
  save("project", { ...p, id: "other", name: "Other" })
  const owner = { id: "owner", owner: true, session: "" }
  const member = { id: "guest", owner: false, session: "" }
  for (const me of [owner, member]) save("user", { id: me.id, name: me.id, role: me.owner ? "owner" : "guest", email: "", at: 1 })
  const old = save("quest", { id: "old", n: 1, project: p.id, title: "Earlier design", goal: "Copper goal",
    state: "delivered", round: 1, at: 1, built: "Copper shipped",
    plan: { summary: "Copper plan", tests: [], risks: [], assumed: [] } })
  for (let n = 2; n <= 12; n++) save("quest", { ...old, id: "q" + n, n, title: "Later " + n, goal: "Later goal", plan: undefined, built: undefined })
  save("quest", { ...old, id: "foreign", project: "other" })
  const sent: { thread: string; text: string }[] = []
  let answer = "invalid"
  const t3 = await import("../../src/t3.ts")
  mock.module("../../src/t3.ts", () => ({
    ...t3,
    start: async (s: typeof server, _p: Project, opts: { model: string; message: string }) => {
      const thread = "new-" + sent.length
      sent.push({ thread, text: opts.message })
      return { server: s.id, thread, model: opts.model, link: "", started: Date.now() }
    },
    look: async () => ({ state: "done", text: answer, link: "" }),
    send: async (run: Run, text: string) => { sent.push({ thread: run.thread, text }) },
    refresh: async () => true,
    settle: async () => {},
  }))
  const { orders } = await import("../../src/orders/say.ts")
  const { say, view, BAD_REPLY, BAD_CITE } = await import("../../src/shared.ts")
  const { buildTurn, godStep, wish, startFresh } = await import("../../src/god.ts")
  const { noteLane } = await import("../../src/god/shared.ts")
  const input = { project: p.id, questChat: old.id, text: "Can we brainstorm?", media: [] }
  for (const questChat of [null, "", 1, "missing", "foreign"]) await assert.rejects(orders.say({ ...input, questChat }, owner))
  await assert.rejects(orders.say(input, member))
  await assert.rejects(say({ ...member, owner: true }, input))
  await assert.rejects(say({ ...owner, session: "expired" }, input))
  assert.throws(() => wish(p, { ...input, by: member.id }))
  assert.throws(() => wish(p, { ...input, by: owner.id, about: old.id }))
  const cite = { quest: old.id, text: old.goal }
  const pending = say(owner, { ...input, cites: [cite] })
  save("project", { ...p, archived: 1 })
  await assert.rejects(pending)
  await assert.rejects(say(owner, input))
  save("project", p)
  assert.equal(all("message").length, 0)

  const id = (n: number) => String(n).padStart(24, "0")
  const note = (n: number) => get("message", id(n))!
  const send = async (n: number, text: string, questChat?: string) => {
    await orders.say({ project: p.id, id: id(n), text, questChat }, owner)
    save("message", { ...note(n), at: 100 + n })
  }
  await send(1, "Copper question", old.id)
  await send(2, "Second copper question", old.id)
  await send(3, "Silver question", "q12")
  assert.equal(all("todo").length, 0, "Quest discussion stays out of workspace to-dos")
  await send(4, "Ordinary question")
  assert.deepEqual(all("todo").map(t => t.from), [id(4)])
  await orders.say({ ...input, id: id(1), text: "duplicate" }, owner)
  assert.equal(note(1).text, "Copper question")
  assert.equal(note(1).questChat, old.id)
  assert.equal(note(1).ownerOnly, true)
  assert.equal(note(1).about, undefined)
  assert.equal(view(member, "message", note(1)), undefined)
  assert.equal(note(4).questChat, undefined)
  assert.equal(view(member, "message", note(4))?.text, "Ordinary question")
  assert.equal(noteLane(note(1)), "quest-chat:old:" + id(1))
  assert.equal(new Set([1, 2, 3, 4].map(n => noteLane(note(n)))).size, 4)
  for (const [scope, text] of [[old.id, "Copper history"], ["q12", "Silver history"], [undefined, "Ordinary history"]] as const) {
    save("message", { id: text, project: p.id, from: "god", text, questChat: scope, ownerOnly: !!scope, at: 90 })
  }
  const step = () => godStep(current())
  async function start(n: number) {
    const count = sent.length
    await step()
    assert.equal(sent.length, count + 1)
    assert.deepEqual(current().reading, [id(n)])
    assert.equal(current().god?.told?.questChat, note(n).questChat)
    return sent.at(-1)!
  }
  async function finish(n: number) {
    answer = JSON.stringify({ reply: "Discussed " + n, notes: [{ id: id(n).slice(-6), became: "answer" }] })
    await step()
    assert.equal(note(n).note, "done")
    const reply = all("message").find(m => m.text === "Discussed " + n)
    assert.ok(reply)
    assert.equal(reply.questChat, note(n).questChat)
    if (reply.questChat) assert.equal(view(member, "message", reply), undefined)
  }
  const a = await start(1)
  for (const part of ["Earlier design", "Copper goal", "Copper plan", "Copper shipped", "delivered", "Copper history", "answer-only"]) assert.ok(a.text.includes(part), part)
  assert.doesNotMatch(a.text, /Ordinary|Silver|Later 12|Second copper/)
  await finish(1)
  save("quest", { ...old, goal: "Updated copper goal" })
  const again = await start(2)
  assert.equal(again.thread, a.thread)
  assert.match(again.text, /Updated copper goal/)
  await finish(2)
  const b = await start(3)
  assert.notEqual(b.thread, a.thread)
  assert.match(b.text, /Silver history/)
  assert.doesNotMatch(b.text, /Copper|Ordinary|Discussed 1/)
  answer = "unreadable answer"
  await step()
  assert.equal(note(3).missed, 1)
  assert.equal(current().god?.told?.questChat, "q12")
  save("message", { ...note(3), missed: 3, state: "failed" })
  const plain = await start(4)
  assert.notEqual(plain.thread, b.thread)
  assert.match(plain.text, /Ordinary history/)
  assert.doesNotMatch(plain.text, /Copper history|Silver history|Silver question|Discussed 1/)
  await finish(4)
  const { orders: retryOrders } = await import("../../src/orders/note-retry.ts")
  retryOrders["note.retry"]({ id: id(3), project: p.id, retrySeq: 0 }, owner)
  assert.equal(note(3).retrySeq, 1)
  assert.equal(note(3).ownerOnly, true)
  const retry = await start(3)
  assert.notEqual(retry.thread, plain.thread)
  assert.match(retry.text, /Silver history/)
  await finish(3)
  await send(5, "Another option?", old.id)
  const resumed = await start(5)
  assert.match(resumed.text, /Discussed 1/)
  assert.doesNotMatch(resumed.text, /Silver|Discussed 3|Ordinary/)
  await finish(5)
  assert.equal(all("quest").length, 13)
  assert.ok(startFresh({ project: p.id, after: "" }))
  save("media", { id: "file", by: owner.id, name: "sample.txt", type: "text/plain", size: 1, at: 1 })
  await say(owner, { ...input, id: id(6), cites: [cite], re: { quest: old.id }, media: ["file"] })
  assert.deepEqual(note(6).media, ["file"])
  assert.equal(note(6).re?.quest, old.id)
  assert.equal(note(6).cites?.[0]?.text, old.goal)
  const fresh = buildTurn(current(), [note(6)], "", { on: false, skills: [] }, undefined)
  assert.doesNotMatch(fresh.message, /Copper history|Discussed 1/)
  for (const [questChat, source] of [[undefined, 6], ["q12", 6], [old.id, 4]] as const) {
    const target = { ...input, questChat, id: id(7) }
    const message = id(source)
    await assert.rejects(orders.say({ ...target, re: { message } }, owner), { message: BAD_REPLY })
    await assert.rejects(orders.say({ ...target, cites: [{ message, text: note(source).text }] }, owner), { message: BAD_CITE })
    assert.ok(!get("message", id(7)))
  }
  await orders.say({ ...input, id: id(7), re: { message: id(6) }, cites: [{ message: id(6), text: note(6).text }] }, owner)
  assert.equal(note(7).re?.message, id(6))
  assert.equal(note(7).cites?.[0]?.message, id(6))
  console.log("Quest Chat owner access, storage, scoped replies and citations, scope switches, retry, fresh start and ordinary replay passed")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
