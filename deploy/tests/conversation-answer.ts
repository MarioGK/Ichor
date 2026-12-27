import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { Message, Project } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-conversation-answer-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_OWNER

try {
  const { save, all, get, newId } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live } = await import("../../src/auth.ts")
  const { testOwnerSession } = await import("../owner-fixture.ts")
  const { setProjectRole, removePerson } = await import("../../src/access.ts")
  const { runWithOwnerSocket } = await import("../../src/owner-action.ts")
  const { orders } = await import("../../src/orders/say.ts")
  const { openNeeds } = await import("../../src/needs.ts")
  const snapshot = () => ({ projects: all("project"), messages: all("message"), users: all("user") })
  const read = (id: string) => get("message", id)!
  const credits = () => all("message").filter(m => m.conversationAnswer)
    .map(({ id, by, at, re, conversationAnswer }) => ({ id, by, at, question: re!.message, conversationAnswer }))
  const pending = (ask: Message) => openNeeds({ ...snapshot(), member: ask.to, quests: [] }).some(n => n.message === ask.id)
  if (process.argv[2] === "restore") {
    const data: ReturnType<typeof snapshot> & { expected: ReturnType<typeof credits> } = await Bun.stdin.json()
    for (const p of data.projects) save("project", p)
    for (const u of data.users) save("user", u)
    for (const m of data.messages.reverse()) save("message", m)
    const { conversationAnswerOf } = await import("../../src/conversation-answer.ts")
    assert.deepEqual(credits().reverse(), data.expected)
    for (const row of data.expected) {
      assert.deepEqual(conversationAnswerOf(read(row.id)), row.conversationAnswer)
      assert.equal(pending(read(row.question!)), false)
    }
    console.log("Restored the same authors, roles, targets and timestamps in a fresh process.")
  } else {
    const global = testOwnerSession()
    const sessions = privateTable<Record<string, unknown>>("sessions")
    function signIn(id: string, name: string) {
      const email = id + "@example.invalid", hash = newId()
      save("user", { id, name, email, role: "guest", at: 1 })
      sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 600_000 })
      return live(hash)!
    }
    const a = signIn("alice", "Alice"), b = signIn("ben", "Ben"), member = signIn("mia", "Mia")
    const p: Project = save("project", {
      id: "garden", name: "Garden", url: "https://example.invalid/g", branch: "main", rule: "any", servers: [], push: "ask",
      models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" }, members: [a.id, b.id, member.id],
    })
    const role = (me: Me, value: "owner" | "member") =>
      setProjectRole(global, p.id, me.id, value, get("project", p.id)!.peopleRev ?? 0)
    role(a, "owner")
    role(b, "owner")
    const ask = (to?: string, at = Date.now()) => save("message", {
      id: newId(), project: p.id, from: "god", asks: true, text: "Which colour?", at, to,
    })
    function reply(me: Me, q: Message, id = newId(), cite = false) {
      const input = {
        id, project: p.id, text: "Blue", re: { message: q.id, from: "you", text: "Fake" },
        ...(cite && { cites: [{ message: q.id, text: q.text }] }),
        by: "fake", at: 1, projectAnswerTo: "fake", conversationAnswer: { name: "Fake", role: "global-owner" },
      }
      const send = () => orders.say(input, me)
      return me.owner ? runWithOwnerSocket(me, "say", { project: p.id, text: input.text, replyTo: q.id }, send) : send()
    }
    for (const actors of [[global, a, b], [a, b, global], [b, global, a]]) {
      const q = ask(), winner = actors[0]!, id = newId()
      const result = await Promise.allSettled(actors.map(me => reply(me, q, me === winner ? id : newId(), true)))
      assert.deepEqual(result.map(r => r.status), ["fulfilled", "rejected", "rejected"])
      const row = read(id)
      assert.deepEqual(row.conversationAnswer, {
        name: get("user", winner.id)!.name, role: winner.owner ? "global-owner" : "project-owner",
      })
      assert.equal(row.by, winner.id)
      assert.ok(row.at >= q.at)
      assert.equal(row.projectAnswerTo, q.id)
      assert.equal(row.re?.message, q.id)
      assert.equal(row.re?.text, q.text)
      await reply(winner, q, id)
      await reply(member, q, id)
      assert.equal(read(id), row)
      assert.equal(all("message").filter(m => m.projectAnswerTo === q.id).length, 1)
      assert.equal(pending(q), false)
    }
    const { conversationAnswerOf } = await import("../../src/conversation-answer.ts")
    const personal = ask(member.id)
    for (const wrong of [global, a, { ...member, session: b.session }]) await assert.rejects(reply(wrong, personal))
    assert.ok(pending(personal))
    const id = newId()
    await reply(member, personal, id)
    await reply(member, personal, id)
    await assert.rejects(reply(member, personal))
    assert.equal(read(id).projectAnswerTo, undefined)
    assert.equal(read(id).by, member.id)
    assert.ok(read(id).at > personal.at)
    assert.deepEqual(conversationAnswerOf(read(id)), { name: "Mia", role: "member" })
    assert.equal(pending(personal), false)

    const ordinary = save("message", { ...ask(), asks: false }), chat = newId()
    await reply(a, ordinary, chat)
    assert.equal(read(chat).conversationAnswer, undefined)
    assert.equal(conversationAnswerOf(read(chat)), undefined)
    const changed = ask(member.id), replaced = newId()
    const waiting = reply(member, changed, replaced, true)
    save("message", { ...changed, text: "Which size?" })
    await assert.rejects(waiting)
    assert.equal(read(replaced), undefined)
    const revoked = newId(), delayed = reply(a, ask(), revoked, true)
    role(a, "member")
    await assert.rejects(delayed)
    assert.equal(read(revoked), undefined)
    save("user", { ...get("user", a.id)!, name: "Renamed" })
    const expired = newId(), logout = reply(b, ask(), expired, true)
    sessions.del(b.session)
    await assert.rejects(logout)
    assert.equal(read(expired), undefined)
    const removed = newId(), leaving = reply(member, ask(member.id), removed, true)
    removePerson(global, p.id, member.id)
    await assert.rejects(leaving)
    assert.equal(read(removed), undefined)
    const stale = newId(), old = ask(undefined, Date.now() - 1000)
    const resetting = reply(global, old, stale, true)
    save("project", { ...get("project", p.id)!, fresh: [{ id: newId(), at: old.at + 1 }] })
    await assert.rejects(resetting)
    assert.equal(read(stale), undefined)
    assert.equal(credits().length, 4)
    const child = Bun.spawnSync([process.execPath, import.meta.path, "restore"], {
      stdin: Buffer.from(JSON.stringify({ ...snapshot(), expected: credits() })), stdout: "inherit", stderr: "inherit",
    })
    assert.equal(child.exitCode, 0)

    // Historical relationships are evaluated against the full store, including earlier implicit settlement.
    save("project", { ...get("project", p.id)!, fresh: [] })
    const ownerRow = all("message").find(m => m.conversationAnswer?.role === "global-owner")!
    const oldOwnerReply = save("message", { ...ownerRow, conversationAnswer: undefined, projectAnswerTo: undefined })
    assert.deepEqual(conversationAnswerOf(oldOwnerReply), ownerRow.conversationAnswer)
    assert.equal(conversationAnswerOf(save("message", { ...oldOwnerReply, text: "Changed" })), undefined)
    save("message", ownerRow)
    const legacy = (q: Message, patch: Partial<Message> = {}) => save("message", {
      id: newId(), project: p.id, from: "you", by: q.to ?? a.id, text: "Blue", at: q.at + 1, note: "done",
      re: { message: q.id, from: "god", project: p.id, text: q.text },
      ...(!q.to && { projectAnswerTo: q.id }), ...patch,
    })
    const shared = ask(undefined, 100), historical = legacy(shared)
    assert.deepEqual(conversationAnswerOf(historical), { name: "Renamed", role: "project-owner" })
    const duplicate = legacy(shared, { by: b.id, at: 103 })
    assert.equal(conversationAnswerOf(historical), undefined)
    assert.equal(conversationAnswerOf(duplicate), undefined)
    const targeted = ask(member.id, 200), exact = legacy(targeted)
    assert.deepEqual(conversationAnswerOf(exact), { name: "Mia", role: "member" })
    assert.equal(conversationAnswerOf(legacy(targeted, { at: 205 })), undefined)
    const implicit = ask(member.id, 300)
    assert.ok(pending(implicit))
    const incidental = legacy(implicit, { re: undefined })
    assert.equal(pending(implicit), false)
    assert.equal(conversationAnswerOf(incidental), undefined)
    assert.equal(conversationAnswerOf(legacy(implicit, { at: 303 })), undefined)
    for (const patch of [{ by: "unknown" }, { by: p.id }, { by: undefined }, { habit: "daily" }, { hops: 1 },
      { back: true }, { other: "elsewhere" }, { projectAnswerTo: "wrong" }, { at: 0 }, { project: "elsewhere" }]) {
      assert.equal(conversationAnswerOf(legacy(ask(undefined, 400), patch)), undefined)
    }
    const lookup = legacy(ask(undefined, 500))
    save("message", { id: "status-" + lookup.id, project: p.id, from: "god", at: 502, text: "Idle" })
    assert.equal(conversationAnswerOf(lookup), undefined)
    console.log("Conversation answer races, retries, revocation, spoofing, settlement and historical ambiguity passed.")
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
