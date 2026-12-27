import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { project } from "../made-up.ts"

const home = mkdtempSync("/tmp/ichor-repair-presence-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_OWNER
const realNow = Date.now

try {
  const { get, save } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { openTry, session } = await import("../../src/auth.ts")
  const { testOwnerSession, ownerAnswer } = await import("../owner-fixture.ts")
  const { setProjectRole, removePerson } = await import("../../src/access.ts")
  const { recordQuestion, setAnswerHandler } = await import("../../src/ask.ts")
  const { saveFixChat } = await import("../../src/stuck/shared.ts")
  const { repairAnswerFrame: frame, repairAnswerHeartbeat: beat, repairAnswerActive: active } =
    await import("../../src/repair-presence.ts")

  let now = realNow()
  Date.now = () => now
  const owner = testOwnerSession()
  const observer = session(new Request("https://example.invalid", { headers: { cookie: openTry().cookie } }))!
  assert.ok(observer.trying)
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  const email = "sam@example.invalid"
  save("user", { id: "sam", name: "Sam", role: "guest", email, at: now })
  sessions.set("scoped", { hash: "scoped", user: "sam", email, via: "ts", until: now + 600_000 })
  const p = save("project", { ...project, id: "one", members: ["sam"], fresh: [] })
  save("project", { ...p, id: "two" })
  const role = (value: "member" | "owner") => setProjectRole(owner, p.id, "sam", value, get("project", p.id)!.peopleRev ?? 0)
  const leader = { thread: "thread", server: "local", link: "t3://thread", model: "m", started: now }
  const { quest: q, question } = recordQuestion(save("quest", {
    id: "quest-one", project: p.id, n: 1, title: "Repair", goal: "Repair", round: 1, state: "planning", at: now, leader,
  }), { who: "leader", run: leader, kind: "asked", about: "other", parts: [{ text: "Retry?", choices: [] }] })
  const phone = {}, desktop = {}
  const key = (user: string, id = question.id) => JSON.stringify([user, id])
  const reply = `reply:one:ask-${question.id}`
  const open = () => active(q.id)
  for (const [hash, value] of [
    ["missing", key(owner.id)], [observer.session, reply], ["scoped", key("sam")],
    [owner.session, key("sam")], [owner.session, key(owner.id, q.id + "-q9")],
    [owner.session, "reply:two:ask-" + question.id], [owner.session, q.id],
    [owner.session, { owner: true, quest: q.id }], [owner.session, "["],
  ] as const) {
    frame(phone, hash, value)
    assert.equal(open(), false)
  }

  role("owner")
  const original = get("message", "ask-" + question.id)!
  save("message", { ...original, ownerOnly: true })
  frame(phone, "scoped", reply)
  assert.equal(open(), false)
  save("message", original)
  frame(phone, "scoped", key("sam"))
  assert.ok(open())
  assert.equal(active("quest-two"), false)
  role("member")
  assert.equal(open(), false)
  role("owner")
  assert.equal(open(), false)
  frame(phone, "scoped", reply)
  assert.ok(open())
  save("message", { ...original, to: "someone-else" })
  assert.equal(open(), false)
  save("message", original)
  frame(phone, "scoped", reply)
  assert.ok(open())
  removePerson(owner, p.id, "sam")
  beat(phone)
  assert.equal(open(), false)
  frame(phone, "scoped", reply)
  assert.equal(open(), false)

  frame(phone, owner.session, key(owner.id))
  frame(desktop, owner.session, reply)
  frame(phone, owner.session, null)
  assert.ok(open(), "closing one editor leaves the other socket alone")
  now += 25_000
  beat(desktop)
  // No more packets after disconnect. The lease lives only until the last heartbeat plus 45 seconds.
  now += 44_999
  assert.ok(open())
  now++
  beat(desktop)
  assert.equal(open(), false, "late heartbeat cannot revive expired presence")
  frame(phone, owner.session, reply)
  assert.ok(open())
  frame(phone, owner.session, null)
  assert.equal(open(), false)
  frame(phone, owner.session, key(owner.id))
  save("project", { ...p, archived: now })
  assert.equal(open(), false)
  save("project", p)
  frame(phone, owner.session, reply)
  assert.ok(open())
  setAnswerHandler(() => {})
  assert.ok(ownerAnswer(q.id, question.id, "Retry").ok)
  assert.equal(open(), false)
  frame(phone, owner.session, reply)
  assert.equal(open(), false)

  const stuck = save("quest", { ...get("quest", q.id)!, state: "stuck",
    help: { state: "asked", n: 3, total: 3, reasons: [], question: "Retry?" } })
  saveFixChat(p, stuck, 3, "Retry?", true)
  const help = "help:" + q.id + ":3"
  const chat = "reply:one:fix-" + q.id + "-3"
  for (const value of [help, chat, key(owner.id, "god:fix-" + q.id + "-3")]) {
    frame(phone, owner.session, value)
    assert.ok(open())
    frame(phone, owner.session, null)
    assert.equal(open(), false)
  }
  frame(phone, owner.session, help)
  save("quest", { ...stuck, help: { ...stuck.help!, question: "Replan?" } })
  assert.equal(open(), false)
  save("quest", stuck)
  frame(phone, owner.session, chat)
  assert.ok(open())
  save("quest", { ...stuck, help: { ...stuck.help!, n: 4 } })
  assert.equal(open(), false)
  for (const value of [chat, help]) frame(phone, owner.session, value)
  assert.equal(open(), false)
  frame(phone, owner.session, "help:" + q.id + ":4")
  assert.ok(open())
  sessions.del(owner.session)
  assert.equal(open(), false)
  console.log("Repair presence checks passed for socket isolation, access changes, request identity and lease expiry.")
} finally {
  Date.now = realNow
  rmSync(home, { recursive: true, force: true })
}
