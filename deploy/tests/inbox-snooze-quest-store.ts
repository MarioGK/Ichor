import assert from "node:assert/strict"
import { openNeeds } from "../../src/needs.ts"
import type { Message, Quest, Question, User } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { startIchor } from "../page.ts"

const at = Date.now() - 10_000
const users: User[] = ["owner", "sam", "pat"].map(id => ({
  id, at, name: id, role: id === "owner" ? "owner" : "guest", email: id + "@example.com", godCaptionStyle: "flag", feast: 12, looked: { news: 13 },
}))
const bay = { ...project, id: "bay", members: ["sam", "pat"], owners: ["sam"] }
const ask: Question = { id: "decision", n: 1, at, who: "leader", server: "fixture", thread: "fixture",
  parts: [{ text: "Which layout?", choices: ["One", "Two"] }], kind: "asked", state: "open", about: "other" }
const campaign = { id: "shared", name: "Launch", order: 1 }
const source: Quest = { id: "source", n: 1, project: bay.id, title: "Choose", goal: "Choose", state: "push?", at, round: 1,
  questions: [ask, { ...ask, id: "old", state: "answered", answer: "One" }], campaign }
const target: Quest = { ...source, id: "target", n: 2, title: "Prepare", questions: [], campaign: { ...campaign, order: 2 } }
const unrelated: Quest = { ...target, id: "unrelated", n: 3, campaign: undefined }
const secret = { ...target, project: "lake", id: "private-target", title: "Private lake work" }
const chat: Message = { id: "prompt", project: bay.id, from: "god", asks: true, text: "Wait for quest 3?", at,
  re: { from: "quest", quest: target.id, text: target.title } }
const q = { project: bay.id, key: "source:question:decision", at, trigger: { kind: "quest", questId: target.id } }
const timed = { ...q, key: "ask:clock", trigger: { kind: "time", until: Date.now() + 600_000 } }
const app = await startIchor({
  docs: [
    ...users.map(doc => ({ kind: "user", doc })),
    { kind: "project", doc: bay }, { kind: "project", doc: { ...project, id: "lake" } },
    ...[source, target, unrelated, secret].map(doc => ({ kind: "quest", doc })),
    { kind: "message", doc: chat },
    { kind: "message", doc: { ...chat, id: "clock", re: undefined, text: "Which time?" } },
  ],
  sessions: users.map(({ id, email }) => ({ token: id, user: id, email })),
})
const sockets = new Set<WebSocket>()
const transcripts: { id: string; frames: any[] }[] = []
async function until(check: () => unknown, why: string) {
  for (const end = Date.now() + 8000; Date.now() < end; await Bun.sleep(10)) if (check()) return
  throw new Error(why)
}
async function page(id: string, since: string | null = "", token = id) {
  const url = app.url.replace(/^http/, "ws") + "/live" + (since === null ? "" : "?since=" + encodeURIComponent(since))
  const ws = new WebSocket(url, { headers: { cookie: "ichor=" + token, origin: app.url } } as never)
  sockets.add(ws)
  const frames: any[] = []
  transcripts.push({ id, frames })
  ws.onmessage = e => frames.push(JSON.parse(String(e.data)))
  await until(() => frames.some(m => m.hello !== undefined), "Missing hello for " + id)
  const hello = frames.find(m => m.hello !== undefined)
  assert.equal(hello.me.id, id)
  const mine = () => frames.findLast(m => m.kind === "user" && (m.doc?.id ?? m.id) === id &&
    (m.doc ?? m.set)?.inboxSnoozes !== undefined)
  const records = () => (mine()?.doc ?? mine()?.set ?? hello.me).inboxSnoozes
  let seq = 0
  async function order(payload: object, denied = false) {
    const ack = "a" + ++seq
    ws.send(JSON.stringify({ order: "inbox.snooze", ...payload, ack }))
    await until(() => frames.some(m => m.ack === ack), "Missing " + ack)
    const result = frames.find(m => m.ack === ack)
    assert.doesNotMatch(JSON.stringify(result), /private-target|Private lake work/)
    assert.equal(!!result.wrong, denied, JSON.stringify({ payload, result }))
  }
  return { hello, frames, order, records, close: () => ws.close() }
}
const saved = (id: string) => app.ts.get<User>("user", id)!
try {
  const owner = await page("owner"), sam = await page("sam"), pat = await page("pat")
  await sam.order(q)
  await until(() => saved("sam").inboxSnoozes?.length === 1 && sam.records()?.length === 1, "Missing linked save")
  await sam.order(q)
  assert.deepEqual(sam.records(), [q])
  assert.equal(owner.records(), undefined)
  assert.equal(pat.records(), undefined)
  await pat.order(q, true)
  for (const bad of [
    { ...q, at: at + 1 }, { ...q, key: "source:question:old" }, { ...q, project: "lake" },
    { ...q, trigger: { ...q.trigger, until: at } }, { ...q, trigger: { ...q.trigger, questId: 2 } },
    ...[source.id, unrelated.id, secret.id, "missing"].map(questId => ({ ...q, trigger: { kind: "quest", questId } })),
  ]) await sam.order(bad, true)
  await owner.order({ ...q, trigger: { ...q.trigger, questId: secret.id } }, true)
  assert.deepEqual(saved("sam").inboxSnoozes, [q])

  const { questSnoozeTargets } = await import("../../src/inbox-snooze-targets.ts")
  const needs = openNeeds({ projects: [bay], users, quests: [source], messages: [chat] })
  const need = needs.find(n => n.key === q.key)!, prompt = needs.find(n => n.key === "ask:prompt")!
  const choices = (quests: Quest[]) => questSnoozeTargets(need, quests, []).map(o => o.id)
  assert.deepEqual(choices([source, target, unrelated, secret]), [target.id])
  assert.deepEqual(choices([{ ...source, campaign: undefined, after: [2] }, target, secret]), [target.id])
  assert.deepEqual(choices([source, target, { ...unrelated, n: 2 }]), [])
  assert.deepEqual(choices([source, { ...target, after: [3] }, { ...unrelated, behind: [1] }]), [])
  assert.deepEqual(choices([source, { ...target, behind: [3] }, { ...unrelated, after: [2] }]), [])
  assert.deepEqual(choices([source, { ...target, goal: "Builds on quest 1" }]), [])
  assert.deepEqual(questSnoozeTargets(prompt, [target, unrelated, secret], [chat]), [target])
  assert.deepEqual(questSnoozeTargets(prompt, [target, unrelated], [{ ...chat, re: undefined }]), [])
  assert.deepEqual(questSnoozeTargets(prompt, [target], [{ ...chat, re: { ...chat.re!, project: "lake" } }]), [])
  const note: Message = { id: "note", from: "you", project: bay.id, at: at - 1, text: "Compare",
    became: { kind: "answer", replyId: chat.id, also: [{ kind: "quest", quest: target.id }] } }
  assert.deepEqual(questSnoozeTargets(prompt, [target], [{ ...chat, re: undefined }, note]), [target])
  assert.deepEqual(questSnoozeTargets(prompt, [target], [{ ...chat, re: undefined }, { ...note, project: "lake" }]), [])
  assert.deepEqual(choices([{ ...source, questions: [{ ...ask, at: at + 1 }] }, target]), [])
  console.log("Strict linked order, local numbers, conversation references and indirect cycles checked")

  await sam.order(timed)
  await owner.order({ ...q, key: "ask:prompt" })
  app.ts.seed("quest", { ...secret, state: "delivered" })
  await until(() => owner.frames.some(m => m.kind === "quest" && (m.id ?? m.doc?.id) === secret.id), "Missing foreign change")
  assert.deepEqual(sam.records(), [q, timed])
  assert.deepEqual(owner.records(), [{ ...q, key: "ask:prompt" }])
  app.ts.seed("quest", { ...target, state: "delivered" })
  await until(() => owner.records()?.length === 0 && sam.records()?.length === 1 &&
    saved("sam").inboxSnoozes?.length === 1, "Connected delivery missed")
  assert.deepEqual(sam.records(), [timed])
  assert.deepEqual(app.ts.get<Quest>("quest", source.id)?.questions, source.questions)
  await sam.order(q, true)

  async function restore() {
    const start = sam.frames.length
    app.ts.seed("quest", target)
    await until(() => sam.frames.slice(start).some(m => m.kind === "quest" && (m.id ?? m.doc?.id) === target.id), "Missing retry")
    assert.deepEqual(sam.records(), [timed])
    await sam.order(q)
    await until(() => sam.records()?.length === 2 && saved("sam").inboxSnoozes?.length === 2, "Missing new selection")
  }
  for (const patch of [{ state: "stopped" }, { campaign: undefined }, { after: [1] }, null]) {
    await restore()
    if (patch) app.ts.seed("quest", { ...target, ...patch })
    else app.ts.remove("quest", target.id)
    await until(() => saved("sam").inboxSnoozes?.length === 1 && sam.records()?.length === 1, "Invalid link persisted")
    await sam.order(q, true)
  }
  await restore()
  // rest is omitted from the member projection. The server must still see the circular wait.
  app.ts.seed("quest", { ...source, rest: { quest: 2, what: ["Remaining work"] } })
  await until(() => sam.records()?.length === 1, "Hidden prerequisite ignored")
  await sam.order(q, true)
  app.ts.seed("quest", source)
  await owner.order({ order: "people.role", project: bay.id, user: "sam", role: "member", peopleRev: 0 })
  await sam.order(q, true)
  await owner.order({ order: "people.role", project: bay.id, user: "sam", role: "owner", peopleRev: 1 })
  await sam.order(q)
  await owner.order({ order: "people.role", project: bay.id, user: "sam", role: "member", peopleRev: 2 })
  await until(() => sam.records()?.length === 0 && saved("sam").inboxSnoozes?.length === 1, "Revoked link survived")
  await owner.order({ order: "people.role", project: bay.id, user: "sam", role: "owner", peopleRev: 3 })
  const back = await page("sam", sam.hello.mark)
  assert.deepEqual(back.hello.me.inboxSnoozes, [timed])
  await back.order(q)
  await until(() => saved("sam").inboxSnoozes?.length === 2, "Missing persisted selection")
  for (const socket of sockets) socket.close()
  await app.restart()
  const resumed = await page("sam", back.hello.mark)
  assert.deepEqual(resumed.hello.me.inboxSnoozes, [timed, q])
  resumed.close()
  await app.stop()
  app.ts.seed("quest", { ...target, state: "delivered" })
  await app.restart()
  const returned = await page("sam", resumed.hello.mark)
  assert.deepEqual(returned.hello.me.inboxSnoozes, [timed])
  await until(() => saved("sam").inboxSnoozes?.length === 1, "Offline delivery was not persisted")
  app.ts.seed("quest", target)
  const admin = await page("owner")
  await until(() => admin.hello.docs.quest.some((o: Quest) => o.id === target.id && o.state === target.state) ||
    admin.frames.some(m => m.kind === "quest" && (m.id ?? m.doc?.id) === target.id), "Retry after restart missing")
  assert.deepEqual(returned.records(), [timed])
  const linkedChat = { ...q, key: "ask:prompt" }
  await returned.order(linkedChat)
  await until(() => returned.records()?.some((r: { key: string }) => r.key === linkedChat.key), "Missing chat selection")
  await admin.order({ order: "say", project: bay.id, id: "a".repeat(24), text: "Blue", re: { message: chat.id } })
  await until(() => returned.records()?.length === 1 && saved("sam").inboxSnoozes?.length === 1, "Answer elsewhere missed")
  assert.deepEqual(returned.records(), [timed])
  app.ts.seed("quest", { ...target, state: "delivered" })
  await returned.order(linkedChat, true)
  const final = await page("sam")
  assert.deepEqual(final.hello.me.inboxSnoozes, [timed])
  assert.deepEqual(app.ts.get<Quest>("quest", source.id)?.questions, source.questions)
  for (const { id, frames } of transcripts) {
    if (id !== "owner") assert.doesNotMatch(JSON.stringify(frames), /private-target|Private lake work/)
    for (const m of frames) {
      for (const u of m.docs?.user ?? []) if (u.id !== id) assert.ok(!("inboxSnoozes" in u))
      if (m.kind === "user" && (m.doc?.id ?? m.id) !== id) assert.doesNotMatch(JSON.stringify(m), /inboxSnoozes/)
    }
  }
  console.log("Delivery online and offline, restart, removal, retry, access restoration, answer elsewhere and private frames checked")
} finally {
  for (const ws of sockets) ws.close()
  await app.close()
}
