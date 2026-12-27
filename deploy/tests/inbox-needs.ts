/** Real question records, member views and push scheduling, with no network or waiting. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { AlertPayload, PushPayload } from "../../src/push.ts"
import type { Message, Quest } from "../../src/types.ts"
import type { send } from "../../src/webpush.ts"

const home = mkdtempSync("/tmp/ichor-inbox-needs-")
process.env.ICHOR_HOME = home
process.env.ICHOR_OWNER = "owner@example.com"
process.env.ICHOR_ORIGIN = "https://ichor.example.test"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_PUSH_WAIT_MS

try {
  const auth = await import("../../src/auth.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const store = await import("../../src/store.ts")
  const push = await import("../../src/push.ts")
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  const { recordQuestion } = await import("../../src/ask.ts")
  const { ownerAnswer } = await import("../owner-fixture.ts")
  const { inInbox, openNeeds } = await import("../../src/needs.ts")
  const { spoken } = await import("../../src/address.ts")
  const { docsFor, older } = await import("../../src/shared.ts")
  const { search } = await import("../../src/search.ts")
  const { collectGoldItems } = await import("../../src/web/game/chat.tsx")
  const { shouldCloseNotification } = await import("../../src/web/notify.tsx")

  let now = Date.UTC(2026, 5, 10, 12)
  const project = store.save("project", {
    id: "p", name: "Garden", url: "https://example.invalid/garden.git", branch: "main",
    rule: "any", servers: [], push: "ask", members: ["ann"],
    models: { god: "a/m", leader: "a/m", party: "a/m", judge: "a/m", helper: "a/m" },
  })
  const owner = store.save("user", { id: "owner", email: "owner@example.com", name: "Owner", role: "owner", at: now })
  store.save("user", { id: "ann", email: "ann@example.com", name: "Ann", role: "guest", at: now })
  const member = { id: "ann", session: "ann", owner: false }
  const hash = auth.sha("owner-session")
  sessions.set(hash, { hash, user: owner.id, email: owner.email, via: "ts", until: Date.now() + 86_400_000 })
  const me = auth.live(hash)!
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
  const p256dh = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url")
  const endpoint = "https://fcm.googleapis.com/fcm/send/inbox"
  await push.start(false, () => now)
  await push.subscribe(me, {
    endpoint, p256dh, auth: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url"), tz: "UTC", v: 2,
  }, now)
  const hits: PushPayload[] = []
  const record: typeof send = async (_, body) => {
    hits.push(JSON.parse(String(body)))
    return 201
  }
  async function flush(after = 0) {
    now += after
    await push.flushOnce(now, record)
    return hits.splice(0)
  }
  async function notification(): Promise<AlertPayload> {
    assert.deepEqual(await flush(), [])
    const rows = await flush(push.WAIT_MS)
    assert.equal(rows.length, 1)
    const item = rows[0]!
    assert(!("close" in item))
    return item
  }

  const quest = (n: number) => store.save("quest", {
    id: "q" + n, n, project: project.id, title: "Export " + n, goal: "Choose format", state: "working", round: 1, at: now,
  })
  const ask = (q: Quest, task: number, ...texts: string[]) => recordQuestion(q, {
    who: "task", task, run: { server: "s", thread: q.id + "-" + task, link: "", model: "a/m", started: now },
    parts: texts.map(text => ({ text, choices: [] })), about: "other", kind: "asked",
  }).question
  const one = quest(1), two = quest(2)
  const a = ask(one, 1, "Include marigolds?")
  const first = await notification()
  assert.equal(first.title, "Garden: Include marigolds?")
  assert.equal(first.body, "The builder of task 1 asks for 'Export 1'.")
  assert.equal(first.url, spoken("/#inbox/" + a.id, [], []))
  assert.deepEqual(first.keys, ["q1:question:" + a.id])
  const shown = { tag: first.tag, data: first }
  const context = { needs: push.currentNeeds(), quests: [one], visible: true }
  for (const open of [{ inbox: true }, { quest: one.id }, { chat: project.id }]) {
    assert(shouldCloseNotification(shown, { ...context, open }))
    assert(!shouldCloseNotification(shown, { ...context, open, visible: false }))
  }
  assert(!shouldCloseNotification(shown, { ...context, open: {} }))

  push.stop()
  await push.start(false, () => now)
  const b = ask(one, 2, "Which format?", "Which size?")
  const c = ask(two, 1, "Which flowers?")
  const needs = push.currentNeeds()
  assert.equal(needs.length, 3)
  for (const [q, question] of [[one, a], [one, b], [two, c]] as const) {
    const n = needs.find(item => item.question === question.id)
    assert(n && inInbox(n))
    assert.equal(n.key, q.id + ":question:" + question.id)
    assert.equal(n.at, question.at)
    assert.equal(n.quest, q.id)
    assert.equal(n.url, "/#inbox/" + question.id)
    assert.deepEqual(n.answers, [])
  }
  assert.equal(needs.find(n => n.question === b.id)?.body, "1. Which format? 2. Which size? The builder of task 2 asks for 'Export 1'.")
  const bundle = await notification()
  assert.equal(bundle.title, "2 questions for you")
  assert.equal(bundle.url, spoken("/#inbox", [], []))
  assert.deepEqual(bundle.keys?.slice().sort(), ["q1:question:" + b.id, "q2:question:" + c.id])
  assert.deepEqual(await flush(push.WAIT_MS), [])

  const gold = collectGoldItems({
    projects: [project], quests: store.all("quest"), messages: store.all("message"), guest: false,
  })
  assert.deepEqual(gold.map(g => g.targetId).sort(), [a, b, c].map(x => "ask-" + x.id).sort())
  assert.equal(new Set(gold.map(g => g.id)).size, 3)

  const shared = docsFor(member)
  assert.equal(shared.quest.length, 2)
  assert(shared.quest.every(q => !("questions" in q)))
  assert(!JSON.stringify(shared).includes("marigolds"))
  assert(!shared.message.some(m => m.question))
  assert.deepEqual(push.needsFor(member), [])
  assert.deepEqual(older(member, project.id, Infinity), [])
  assert(search(me, { text: "marigolds" }).length > 0)
  assert.deepEqual(search(member, { text: "marigolds" }), [])
  assert(ownerAnswer(one.id, a.id, "Include daisies", "owner").ok)
  assert(!JSON.stringify(docsFor(member)).includes("Include daisies"))
  assert(shouldCloseNotification(shown, { ...context, needs: push.currentNeeds(), open: {}, visible: false }))
  assert.deepEqual(await flush(), [{ close: true, tags: [first.tag], badge: 2 }])

  const input = { users: [owner], projects: [project], messages: [], quests: [store.get("quest", one.id)!] }
  assert.deepEqual(openNeeds({ ...input, member: member.id }), [])
  assert.deepEqual(push.answer(me, { endpoint, key: first.keys![0]!, action: "0" }), { ok: false, url: "/#inbox" })
  const q = input.quests[0]!
  const wants: Quest["wants"] = { tier: "party", model: "a/m", models: [{ model: "a/other" }] }
  assert.deepEqual(openNeeds({ ...input, quests: [{ ...q, wants }] }).map(n => n.kind).sort(), ["model", "question"])
  const text = "Which flowers should appear in the annual export for each garden when several varieties have the same name?"
  const long = { ...b, id: "one/two", who: "judge" as const, parts: [{ text, choices: [] }] }
  const clipped = openNeeds({ ...input, quests: [{ ...q, questions: [long] }] })[0]!
  assert(clipped.title.length <= 90 && clipped.title.endsWith("…"))
  assert.equal(clipped.body, text + " The Angel asks for 'Export 1'.")
  assert.equal(clipped.url, "/#inbox/one%2Ftwo")
  for (const state of ["paused", "delivered", "stopped"] as const) {
    assert.deepEqual(openNeeds({ ...input, quests: [{ ...q, state }] }), [])
  }
  assert.deepEqual(openNeeds({ ...input, projects: [{ ...project, archived: now }] }), [])
  for (const [state, kind] of [["stuck", "stuck"], ["asking", "plan"]] as const) {
    assert.deepEqual(openNeeds({ ...input, quests: [{ ...q, state }] }).map(n => n.kind).sort(), [kind, "question"].sort())
  }
  const messages: Message[] = [
    { id: "ask/one", project: project.id, from: "god", asks: true, at: 1, text: "Which day?" },
    { id: "ask/two", project: project.id, from: "god", asks: true, at: 2, text: "Which month?" },
    { id: "reply", project: project.id, from: "you", by: owner.id, at: 3, text: "May", re: { message: "ask/two", from: "god", text: "Which month?" } },
  ]
  const chat = { ...input, quests: [], messages }
  assert.deepEqual(openNeeds(chat).map(n => n.url), ["/#inbox/ask%2Fone"])
  assert.deepEqual(collectGoldItems({ ...chat, guest: false, meId: owner.id }).map(g => g.targetId), ["ask/one"])
  const ordinary = { ...messages[1]!, asks: false }
  assert.deepEqual(openNeeds({ ...chat, messages: [messages[0]!, ordinary, messages[2]!] }), [])
  const theirs = { ...ordinary, id: "member", asks: true, to: member.id }
  assert.deepEqual(openNeeds({ ...chat, messages: [theirs], member: member.id }).map(n => n.url), ["/#w/p/chat/member"])

  const request: Message = {
    ...messages[0]!, id: "reply-habit/one-notice", ownerOnly: true, notice: { kind: "request" },
  }
  const second: Message = { ...request, id: "reply-todo-two-notice", todoOnly: true, at: 2 }
  const requests = { ...chat, messages: [request, second] }
  const keys = (...history: Message[]) => openNeeds({ ...requests, messages: [...requests.messages, ...history] }).map(n => n.key)
  const both = [`ask:${request.id}`, `ask:${second.id}`]
  assert.deepEqual(openNeeds(requests).map(n => [n.key, n.message, n.url]), [
    [both[0], request.id, "/#inbox/reply-habit%2Fone-notice"],
    [both[1], second.id, "/#inbox/reply-todo-two-notice"],
  ])
  const invalid: Message[] = [
    ...(["message", "progress", "warning"] as const).map(kind => ({ ...request, id: kind, notice: { kind } })),
    { ...request, id: "cancelled", asks: false },
    { ...request, id: "shared", ownerOnly: false },
    { ...request, id: "missing", ownerOnly: undefined },
    { ...request, id: "addressed", to: member.id },
    { ...request, id: "wrong-source", from: "you", note: "open", state: "failed" },
  ]
  assert.deepEqual(openNeeds({ ...chat, messages: invalid }), [])
  for (const projectOwner of [false, true]) {
    assert.deepEqual(openNeeds({
      ...chat, projects: [{ ...project, projectOwner }], member: member.id, messages: [...requests.messages, ...invalid],
    }), [])
  }

  const unrelated: Message = { id: "chat", project: project.id, from: "you", by: owner.id, at: 3, text: "Another wish" }
  const re = { message: request.id, project: project.id, from: "god" as const, text: request.text }
  const targeted: Message = { ...unrelated, id: "targeted", text: "Tuesday", re }
  for (const reply of [
    unrelated, messages[2]!, { ...targeted, by: member.id }, { ...targeted, at: request.at },
    { ...targeted, project: "elsewhere" }, { ...targeted, re: { ...re, project: "elsewhere" } },
    { ...targeted, by: member.id, projectAnswerTo: request.id },
    { ...targeted, re: { ...re, message: "warning" } },
  ]) assert.deepEqual(keys(reply), both)
  assert.deepEqual(keys(targeted, { ...ordinary, id: "status-" + targeted.id, at: 4 }), both)
  assert.deepEqual(keys(targeted), [both[1]])
  assert.deepEqual(keys(targeted, { ...request }, { ...second }), [both[1]])
  assert.deepEqual(keys({ ...request }, { ...second }), both)
  assert.deepEqual(keys({ ...request, asks: false }), [both[1]])
  assert.deepEqual(keys(targeted, { ...targeted, id: "next", re: { ...re, message: second.id } }), [])
  assert.deepEqual(collectGoldItems({ ...requests, messages: [...requests.messages, unrelated, targeted],
    guest: false, meId: owner.id }).map(g => g.targetId), [second.id])
  assert.deepEqual(openNeeds({ ...requests, projects: [{ ...project, archived: now }] }), [])
  assert.deepEqual(openNeeds({ ...requests, projects: [{ ...project, fresh: [{ id: "fresh", at: 2 }] }] })
    .map(n => n.key), [both[1]])
  assert.deepEqual(openNeeds({ ...chat, messages: [messages[0]!, unrelated] }), [])

  push.look(me, endpoint, true, "socket", now)
  ask(two, 2, "Which border?")
  assert.deepEqual(await flush(), [])
  assert.deepEqual(await flush(push.WAIT_MS), [])
  push.look(me, endpoint, false, "socket", now)
  assert.deepEqual(await flush(), [])
  now = Date.UTC(2026, 5, 10, 23)
  ask(two, 3, "Which color?")
  assert.deepEqual(await flush(), [])
  assert.deepEqual(await flush(push.WAIT_MS), [])
  push.stop()
  console.log("Three separate questions, one new bundle after restart, targeted replies, quiet hours, visibility, close and member privacy passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
