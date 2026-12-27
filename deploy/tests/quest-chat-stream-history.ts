import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Piece } from "../../src/web/saying.ts"

const dir = mkdtempSync("/tmp/ichor-quest-stream-")
process.env.ICHOR_HOME = dir
process.env.ICHOR_TEST = "1"
process.env.ICHOR_EMPTY = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { save, openStore } = await import("../../src/store.ts")
  await openStore()
  const { listenToGods, hearGods } = await import("../../src/saying.ts")
  const { take } = await import("../../src/hear.ts")
  const { orders } = await import("../../src/orders/say.ts")
  const { docsFor } = await import("../../src/shared.ts")
  const { CHAT_PAGE, historyStart } = await import("../../src/chat-history.ts")
  const owner = { id: "owner", session: "", owner: true }
  const member = { id: "member", session: "", owner: false }
  const guest = { ...member, id: "outside" }
  const otherOwner = { ...owner, id: "other-owner" }
  save("user", { id: otherOwner.id, name: "Other", email: "", role: "owner", at: 1 })
  const models = { god: "m/g", leader: "m/l", party: "m/p", helper: "m/h", judge: "m/j" }
  const p = save("project", { id: "p", name: "Test", branch: "main", url: "u", rule: "any", servers: [], models, push: "ask", members: [member.id] })
  for (const [n, id] of ["a", "b"].entries()) save("quest", {
    id, project: p.id, n: n + 1, title: id, goal: id, round: 1, state: "working", at: 1,
  })
  const message = (id: string, at: number, questChat?: string) => save("message", {
    id, project: p.id, from: "god", text: id, at, questChat, ownerOnly: !!questChat,
  })
  for (let i = 1; i <= CHAT_PAGE + 2; i++) {
    message("a" + i, i, "a")
    message("plain" + i, i + 1000)
    message("b" + i, i + 2000, "b")
  }
  const preview = docsFor(owner).message
  assert.ok(!preview.some(m => m.questChat === "a"))
  const request = { project: p.id, before: Number.MAX_SAFE_INTEGER }
  const scoped = { ...request, questChat: "a" }
  const page = orders.older(scoped, owner).older
  assert.equal(page.length, CHAT_PAGE)
  assert.ok(page.every(m => m.questChat === "a"))
  assert.deepEqual(orders.older({ ...scoped, before: page[0]!.at }, owner).older.map(m => m.id), ["a1", "a2"])
  assert.deepEqual(orders.older({ ...scoped, to: "b1" }, owner).older, [])
  assert.deepEqual(orders.older({ ...scoped, since: CHAT_PAGE }, owner).older.slice(-2).map(m => m.id), ["a301", "a302"])
  assert.deepEqual(orders.older(scoped, member).older, [])
  assert.throws(() => orders.older({ ...scoped, questChat: 42 }, owner))
  assert.ok(orders.older(request, owner).older.every(m => !m.questChat))
  assert.equal(historyStart(preview)[p.id], 1003)
  console.log("Older pages, targets and read boundaries stay within their conversation")

  listenToGods()
  const join = (me: typeof owner) => {
    const pieces: Piece[] = []
    hearGods(me, raw => pieces.push(JSON.parse(raw).saying))
    return pieces
  }
  const mine = join(owner), theirs = join(member), outside = join(guest), another = join(otherOwner)
  const line = { server: "s", last: 0, open: true, proven: true, wrong: 0, send() {}, end() {} }
  const emit = (id: string, reply: string) => take("s", line, JSON.stringify({
    id, say: "item", runs: 1, from: 0, text: JSON.stringify({ reply }),
  }))
  const god = { server: "s", thread: "private", model: models.god, started: 4000, link: "" }
  const note = save("message", { id: "note", project: p.id, at: 3999, from: "you", by: owner.id,
    text: "Discuss", note: "open", questChat: "a", ownerOnly: true })
  const told = { questChat: "a", abilities: [], quests: {}, memory: {}, routines: {}, leaders: {}, gods: {}, routing: "", folder: "" }
  save("project", { ...p, reading: [note.id], god, memberGod: { ...god, thread: "member-thread" } })
  emit("member-thread", "Not the owner's reply")
  emit(god.thread, "Private")
  save("project", { ...p, reading: [note.id], god: { ...god, told } })
  emit(god.thread, "Private answer")
  assert.deepEqual(mine.map(s => [s.questChat, s.from, s.text]), [["a", 0, "Private"], ["a", 7, " answer"]])
  assert.equal(theirs.length, 0)
  assert.deepEqual(outside, [])
  assert.deepEqual(another, [])
  const late = join(owner)
  assert.equal(late[0]?.questChat, "a")
  assert.equal(late[0]?.text, "Private answer")
  assert.deepEqual(join(member), [])
  assert.deepEqual(join(guest), [])
  assert.deepEqual(join(otherOwner), [])
  assert.deepEqual(join({ ...owner, session: "expired" }), [])
  // A replacement note cannot claim the stream already opened for someone else.
  save("message", { ...note, by: otherOwner.id })
  assert.deepEqual(join(otherOwner), [])
  emit(god.thread, "After changing authors")
  assert.equal(mine.at(-1)?.end, true)
  assert.deepEqual(join(owner), [])
  save("project", { ...p, reading: [note.id], god: { ...god, told } })
  emit(god.thread, "Same turn, still private")
  assert.deepEqual(join(otherOwner), [])
  save("project", p)
  save("message", note)
  save("project", { ...p, id: "elsewhere" })
  save("quest", { id: "foreign", project: "elsewhere", n: 1, title: "Foreign", goal: "Foreign", round: 1, state: "working", at: 1 })
  const invalid = [
    [note.id, "plain1"], ["missing"],
    [save("message", { ...note, id: "missing-quest", questChat: "gone" }).id],
    [save("message", { ...note, id: "foreign-quest", questChat: "foreign" }).id],
    [save("message", { ...note, id: "foreign-note", project: "elsewhere" }).id],
    [save("message", { ...note, id: "member-note", by: member.id }).id],
    [save("message", { ...note, id: "private-note", questChat: undefined }).id],
    [save("message", { ...note, id: "routine", habit: "weekly" }).id],
    [save("message", { ...note, id: "wake", wake: { quest: "a", n: 1 } }).id],
  ]
  for (const [i, reading] of invalid.entries()) {
    const thread = "invalid-" + i
    save("project", { ...p, reading, god: { ...god, thread, started: 4100 + i } })
    emit(thread, "Must not be streamed")
    assert.deepEqual(join(owner), [], reading.join(", "))
  }
  save("project", { ...p, reading: [note.id], god: { ...god, told: { ...told, questChat: "b" } } })
  emit(god.thread, "Mismatched thread")
  assert.deepEqual(join(owner), [])
  assert.equal(mine.length, 3)
  assert.equal(theirs.length + outside.length + another.length, 0)
  save("project", { ...p, god: { ...god, thread: "ordinary", started: 5000 } })
  assert.equal(mine.at(-1)?.end, true)
  emit("ordinary", "Shared")
  assert.equal(mine.at(-1)?.questChat, undefined)
  assert.equal(theirs.at(-1)?.text, "Shared")
  console.log("Scoped stream deltas and reconnect replay reach only the owner, ordinary replies stay shared")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
