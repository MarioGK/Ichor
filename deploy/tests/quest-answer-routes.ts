import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { Project, Question } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-quest-answer-routes-")
process.env.ICHOR_HOME = home
process.env.ICHOR_OWNER = "ada@example.invalid"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { get, save, newId } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live } = await import("../../src/auth.ts")
  const { setProjectRole, removePerson } = await import("../../src/access.ts")
  const { allow } = await import("../../src/allow.ts")
  const { orders: card } = await import("../../src/orders/answer.ts")
  const { orders: chat } = await import("../../src/orders/say.ts")
  const { runWithOwnerSocket, verifiedAnswerAttribution } = await import("../../src/owner-action.ts")
  const { applyAnswers } = await import("../../src/decide.ts")
  const { recordQuestion, setAnswerHandler } = await import("../../src/ask.ts")
  const { buildSettledRepeat, ensureRepeatMessage } = await import("../../src/answer-repeat.ts")
  const { openNeeds } = await import("../../src/needs.ts")
  setAnswerHandler(undefined)
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  const receipts = privateTable<{ actor: string; at: number; target_id: string }>("owner_receipts")
  function login(name: string) {
    const id = name.toLowerCase(), email = id + "@example.invalid", hash = newId()
    if (!get("user", id)) save("user", { id, name, email, role: id === "ada" ? "owner" : "guest", at: 1 })
    sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 600_000 })
    return live(hash)!
  }
  const ada = login("Ada"), ben = login("Ben"), cam = login("Cam")
  function workspace(id: string, owners: string[]): Project {
    save("project", {
      id, name: id, url: "https://example.invalid/p", branch: "main", rule: "any", servers: [], push: "ask",
      models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
      members: [ben.id, cam.id],
    })
    for (const user of owners) setProjectRole(ada, id, user, "owner", get("project", id)!.peopleRev ?? 0)
    return get("project", id)!
  }
  const left = workspace("left", [ben.id, cam.id]), right = workspace("right", [cam.id])
  function ask(p: Project, n: number, kind: Question["kind"] = "asked") {
    const id = p.id + "-" + n
    const leader = { thread: id, server: "local", link: "t3://" + id, model: "m", started: Date.now() }
    const q = save("quest", { id, project: p.id, n, title: id, goal: id, round: 1, state: "planning", at: 1, leader })
    const { question } = recordQuestion(q, { who: "leader", run: leader, kind, about: "other",
      parts: [{ text: "Choose a layout", choices: ["List", "Table"] }] })
    return { quest: id, question: question.id }
  }
  type Target = ReturnType<typeof ask>
  const read = (t: Target) => get("quest", t.quest)!.questions![0]!
  function direct(me: Me, t: Target, text: string, interrupt = () => {}) {
    const input = { ...t, text }
    if (!me.owner) allow(me, "answer", input)
    return runWithOwnerSocket(me, "answer", { ...input, project: get("quest", t.quest)!.project }, () => {
      interrupt()
      card.answer(input)
    })
  }
  async function reply(me: Me, p: Project, message: string, text: string, id = newId(), cite = false) {
    const input = { id, project: p.id, text, re: { message },
      ...(cite && { cites: [{ message, text: get("message", message)!.text }] }) }
    await runWithOwnerSocket(me, "say", { project: p.id, text, replyTo: message }, () => chat.say(input, me))
    return id
  }
  function settle(p: Project, t: Target, id: string) {
    const m = get("message", id)!
    return applyAnswers({ p, notePool: [m], noteOf: key => key === id ? m : undefined,
      raw: [{ question: t.question, note: id }], turnDone: {}, doneNote() {} }).accepted
  }
  const start = Date.now()
  function check(t: Target, expected: [Me, "answered" | "corrected", string?][]) {
    const q = get("quest", t.quest)!, x = read(t)
    const ids = x.answerActions ?? []
    assert.equal(ids.length, expected.length)
    assert.equal(new Set(ids).size, ids.length)
    if (ids.length) assert.equal(x.ownerAction, ids.at(-1))
    assert.deepEqual(verifiedAnswerAttribution(q, x), expected.map(([me, action, source], i) => {
      const receipt = receipts.get(ids[i]!)!
      assert.equal(receipt.actor, me.id)
      assert.equal(receipt.target_id, source ?? "")
      assert.ok(receipt.at >= start && receipt.at <= Date.now())
      return { name: get("user", me.id)!.name, role: me.owner ? "global" : "project", action, at: receipt.at }
    }))
    return [...ids]
  }

  const a = ask(left, 1), b = ask(right, 1)
  // Notification taps open this same card. Only ordinary God questions have push reply buttons.
  const needs = openNeeds({ projects: [left], quests: [get("quest", a.quest)!], messages: [get("message", "ask-" + a.question)!], users: [] })
  assert.deepEqual(needs.filter(n => n.kind === "question").map(n => [n.question, n.answers]), [[a.question, []]])
  assert.throws(() => direct(ben, b, "List"))
  assert.throws(() => direct(ada, { ...a, question: b.question }, "List"))
  await assert.rejects(reply(ada, left, "ask-" + b.question, "List"))
  check(b, [])
  assert.throws(() => direct(cam, a, "Table", () => direct(ben, a, "List")))
  assert.equal(read(a).answer, "List")
  const first = check(a, [[ben, "answered"]])
  assert.throws(() => direct(login("Ben"), a, "List"))
  assert.deepEqual(check(a, [[ben, "answered"]]), first)

  const note = await reply(ada, right, "ask-" + b.question, "Table")
  const other = ask(right, 2)
  assert.equal(settle(right, other, note), 0)
  assert.equal(settle(right, b, note), 1)
  await reply(login("Ada"), right, "ask-" + b.question, "List", note)
  assert.equal(settle(right, b, note), 0)
  assert.equal(read(b).answer, "Table")
  check(b, [[ada, "answered", note]])
  check(other, [])
  const stale = await reply(ada, right, "ask-" + other.question, "Table")
  direct(cam, other, "List")
  assert.equal(settle(right, other, stale), 0)
  check(other, [[cam, "answered"]])

  const retry = ask(left, 2, "unread")
  direct(ada, retry, "try again!")
  assert.equal(read(retry).answer, "Try again")
  check(retry, [[ada, "answered"]])
  const pending = ask(left, 3)
  assert.throws(() => direct(ben, pending, "List", () => setProjectRole(ada, left.id, ben.id, "member", left.peopleRev ?? 0)))
  assert.throws(() => direct(cam, pending, "Table", () => removePerson(ada, left.id, cam.id)))
  assert.equal(get("project", left.id)!.owners?.includes(ben.id) ?? false, false)
  assert.equal(get("project", left.id)!.members?.includes(cam.id), false)
  const expired = login("Ada")
  const submitted = reply(expired, left, "ask-" + pending.question, "Table", newId(), true)
  sessions.del(expired.session)
  await assert.rejects(submitted, /What you replied to is not here/)
  const ambiguous = await reply(ada, left, "ask-" + pending.question, "List")
  const item = read(pending)
  save("quest", { ...get("quest", pending.quest)!, questions: [item, { ...item }] })
  assert.equal(settle(left, pending, ambiguous), 0)
  check(pending, [])
  assert.deepEqual(check(a, [[ben, "answered"]]), first)

  const t = ask(left, 4), q = get("quest", t.quest)!, draft = read(t)
  const settled = buildSettledRepeat(draft, { version: 1, source: "memory", sourceId: "layout", revision: "1",
    project: left.id, quest: q.id, scope: "report", decision: "report-layout-v1", parts: draft.parts,
    answer: "List", reason: "Saved layout" }, Date.now())
  const saved = save("quest", { ...q, questions: [{ ...settled, sent: true }] })
  const message = ensureRepeatMessage(saved, saved.questions![0]!)!.id
  check(t, [])
  assert.throws(() => direct(ada, t, "Table"))
  const delayed = reply(ada, left, message, "Grid", newId(), true)
  const one = await reply(login("Ada"), left, message, "Table")
  await assert.rejects(delayed, /What you replied to is not here/)
  const original = check(t, [[ada, "corrected", one]])
  const two = await reply(ada, left, message, "Cards")
  await reply(login("Ada"), left, message, "Table", one)
  assert.equal(read(t).answer, "Cards")
  assert.equal(check(t, [[ada, "corrected", one], [ada, "corrected", two]])[0], original[0])
  console.log("Quest answer routes passed for competing Owners, reconnects, revoked access, workspace collisions and corrections.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
