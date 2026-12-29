import assert from "node:assert/strict"
import type { InboxSnooze } from "../../src/inbox-snooze.ts"
import { openNeeds } from "../../src/needs.ts"
import type { Message, Quest, User } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { startIchor } from "../page.ts"

const at = Date.now() - 10_000
const users: User[] = ["owner", "sam", "pat"].map(id => ({
  id, at, name: id, role: id === "owner" ? "owner" : "guest", email: id + "@example.com", godCaptionStyle: "flag", feast: 12, looked: { news: 13 },
}))
const bay = { ...project, id: "bay", members: ["sam", "pat"], owners: ["sam"] }
const ask = { id: "decision", n: 1, at, who: "leader", server: "fixture", thread: "fixture",
  parts: [{ text: "Which layout?", choices: ["One", "Two"] }], kind: "asked", state: "open", about: "other" } as const
const quest = { id: "launch", project: "bay", n: 1, title: "Launch", goal: "Deliver", state: "push?", round: 1, at,
  questions: [ask, { ...ask, id: "old", state: "answered", answer: "Two" }] }
const god: Message = { id: "prompt", project: "bay", from: "god", asks: true, text: "Which colour?", at }
const trigger = { kind: "time", until: Date.now() + 600_000 } as const
const q = { project: "bay", key: "launch:question:decision", at, trigger } satisfies InboxSnooze
const g = { ...q, key: "ask:prompt" } satisfies InboxSnooze
const needs = openNeeds({ projects: [bay], users, quests: [], messages: [god] })
assert.equal(needs.length, 1)

const app = await startIchor({
  docs: [
    ...users.map(doc => ({ kind: "user", doc })),
    { kind: "project", doc: bay },
    { kind: "project", doc: { ...project, id: "lake", members: ["sam"] } },
    { kind: "project", doc: { ...project, id: "archive", archived: at } },
    { kind: "quest", doc: quest },
    { kind: "quest", doc: { ...quest, project: "lake", id: "other" } },
    { kind: "quest", doc: { ...quest, id: "blocked", n: 2, state: "paused", behind: [1], questions: [] } },
    { kind: "message", doc: god },
    { kind: "message", doc: { ...god, id: "hidden", ownerOnly: true } },
    { kind: "message", doc: { ...god, id: "direct", to: "pat" } },
    { kind: "message", doc: { ...god, id: "archived", project: "archive" } },
  ],
  sessions: [
    ...users.map(({ id, email }) => ({ token: id, user: id, email })),
    { token: "phone", user: "sam", email: "sam@example.com" },
  ],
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
    assert.equal(!!result.wrong, denied, JSON.stringify({ payload, result }))
  }
  return { hello, frames, order, records, close: () => ws.close() }
}
const saved = (id: string) => app.ts.get<User>("user", id)!
const unchanged = () => [app.ts.docs("quest"), app.ts.docs("message"), saved("owner"), saved("pat")]
try {
  const admin = await page("owner"), legacy = await page("owner", null), pat = await page("pat")
  assert.equal(pat.records(), undefined)
  const first = await page("sam"), second = await page("sam", "", "phone")
  const before = unchanged()
  await pat.order(q, true)
  await first.order({ ...q, project: "lake", key: "other:question:decision" }, true)
  for (const key of ["ask:hidden", "ask:direct", "launch:question:old", "launch:ready::" + at])
    await first.order({ ...q, key }, true)
  await admin.order({ ...q, project: "lake" }, true)
  await admin.order({ ...q, project: "archive", key: "ask:archived" }, true)
  await admin.order({ ...q, user: "sam" }, true)
  await first.order({ ...q, at: at + 1 }, true)
  for (const bad of [undefined, {}, { kind: "quest", quest: 1 }, { ...trigger, extra: true },
    ...[at, trigger.until + 0.5, Number.MAX_SAFE_INTEGER, String(trigger.until)].map(until => ({ kind: "time", until }))])
    await admin.order({ ...q, trigger: bad }, true)
  assert.equal(first.records(), undefined)
  await first.order(q)
  await first.order(q)
  await until(() => second.records()?.length === 1 && saved("sam").inboxSnoozes?.length === 1, "Second device or storage missed save")
  assert.deepEqual(second.records(), [q])
  assert.deepEqual(saved("sam"), { ...users[1], inboxSnoozes: [q] })
  assert.deepEqual(unchanged(), before)
  // The API projection imports server auth and storage. Bind both to the fixture first.
  Object.assign(process.env, app.ts.env, { ICHOR_HOME: app.homeDir })
  const { forOwnerApi, forOwner } = await import("../../src/owner-view.ts")
  assert.ok(!("inboxSnoozes" in forOwner("user", saved("sam"), "sam")))
  assert.ok(!("inboxSnoozes" in forOwnerApi("user", saved("sam"))))
  assert.equal(admin.records(), undefined)
  // The previous server must first be able to reject the valid socket order.
  const { snoozeFor } = await import("../../src/inbox-snooze.ts")
  assert.equal(snoozeFor(needs[0]!, [g], trigger.until - 1), g)
  assert.equal(needs.filter(n => !snoozeFor(n, [g], trigger.until)).length, 1)
  for (const different of [{ at: at + 1 }, { project: "lake" }, { key: "ask:other" }])
    assert.equal(snoozeFor(needs[0]!, [{ ...g, ...different }], at), undefined)

  await second.order({ ...q, trigger: null })
  await second.order({ ...q, trigger: null })
  await until(() => first.records()?.length === 0, "Early return did not clear the first device")
  const resumed = await page("sam", second.hello.mark)
  assert.equal(resumed.hello.more, true)
  assert.deepEqual(resumed.hello.me.inboxSnoozes, [])
  assert.deepEqual(resumed.hello.docs.user.find((u: User) => u.id === "sam").inboxSnoozes, [])
  await first.order(q)
  await first.order(g)
  await first.order(q)
  await first.order({ order: "look", project: "bay", at: 42 })
  await admin.order(g)
  await admin.order({ order: "inbox.priority", project: "bay", priority: 2 })
  await until(() => saved("sam").looked?.["w:bay"] === 42 && saved("owner").inboxPriority?.bay === 2 &&
    legacy.records()?.length === 1, "Account updates missing")
  assert.deepEqual(saved("sam").inboxSnoozes, [q, g])
  assert.deepEqual(saved("owner").inboxSnoozes, [g])
  for (const ws of sockets) ws.close()
  await app.restart()
  const owner = await page("owner", admin.hello.mark), sam = await page("sam", resumed.hello.mark), device = await page("sam", "", "phone")
  // Persisted feed marks can resume after restart. Only the fresh phone requests a full snapshot.
  assert.equal(device.hello.more, undefined)
  assert.deepEqual(device.hello.me.inboxSnoozes, [q, g])
  assert.deepEqual(owner.hello.docs.user.find((u: User) => u.id === "owner").inboxSnoozes, [g])
  assert.equal(sam.hello.me.godCaptionStyle, "flag")
  assert.equal(sam.hello.me.looked["w:bay"], 42)
  assert.equal(owner.hello.me.godCaptionStyle, "flag")
  assert.deepEqual(owner.hello.me.inboxPriority, { bay: 2 })
  assert.deepEqual(sam.hello.docs.user.find((u: User) => u.id === "sam").inboxSnoozes, [q, g])
  assert.deepEqual(sam.hello.me.inboxSnoozes, [q, g])
  assert.deepEqual(owner.hello.me.inboxSnoozes, [g])
  await owner.order({ order: "say", project: "bay", id: "a".repeat(24), text: "Blue", re: { message: god.id } })
  await until(() => owner.records()?.length === 0 && sam.records()?.length === 1, "Answer did not retire the God reminder")
  assert.deepEqual(sam.records(), [q])
  await device.order(g, true)
  await owner.order({ ...g, trigger: null }, true)
  const reconnect = await page("owner", owner.hello.mark)
  assert.deepEqual(reconnect.hello.me.inboxSnoozes, [])
  assert.deepEqual(reconnect.hello.docs.user.find((u: User) => u.id === "owner").inboxSnoozes, [])
  await owner.order(q)
  await until(() => saved("owner").inboxSnoozes?.[0]?.key === q.key, "Inactive reminder not pruned")
  assert.deepEqual(saved("owner").inboxSnoozes, [q])
  await owner.order({ order: "people.role", project: "bay", user: "sam", role: "member", peopleRev: 0 })
  await until(() => sam.records()?.length === 0 && device.records()?.length === 0, "Demotion left private reminders")
  await sam.order(q, true)
  await device.order({ ...q, trigger: null }, true)
  const revoked = await page("sam", sam.hello.mark)
  assert.deepEqual(revoked.hello.me.inboxSnoozes, [])
  assert.deepEqual(revoked.hello.docs.user.find((u: User) => u.id === "sam").inboxSnoozes, [])
  assert.equal(revoked.hello.more, undefined)
  await owner.order({ order: "people.role", project: "bay", user: "sam", role: "owner", peopleRev: 1 })
  await sam.order(q)
  await until(() => device.records()?.length === 1, "Missing reminder before removal")
  await owner.order({ order: "people.remove", project: "bay", user: "sam", peopleRev: 2 })
  await until(() => sam.records()?.length === 0 && device.records()?.length === 0, "Removal left private reminders")
  await device.order(q, true)
  const removed = await page("sam", revoked.hello.mark)
  assert.deepEqual(removed.hello.me.inboxSnoozes, [])
  assert.ok(!removed.hello.docs.project.some((p: { id: string }) => p.id === "bay"))
  assert.deepEqual(owner.records(), [q])
  app.ts.seed("quest", { ...quest, questions: [{ ...ask, at: at + 1 }] })
  await until(() => owner.records()?.length === 0, "Replacement inherited an old reminder")
  await owner.order(q, true)
  await owner.order({ ...q, trigger: null }, true)
  const replacement = { ...q, at: at + 1 }
  await owner.order(replacement)
  await until(() => owner.records()?.[0]?.at === replacement.at, "New identity was not saved")
  app.ts.seed("quest", { ...quest, questions: [{ ...ask, at: at + 1, state: "answered", answer: "One" }] })
  await until(() => owner.records()?.length === 0 && owner.frames.some(m => m.kind === "quest" &&
    (m.doc ?? m.set)?.questions?.[0]?.state === "answered"), "Answer elsewhere did not retire the quest reminder")
  await owner.order(replacement, true)
  assert.deepEqual((await page("owner")).hello.me.inboxSnoozes, [])
  assert.deepEqual(app.ts.get<Quest>("quest", "blocked")?.behind, [1])
  // No account write between this mark and expiry. Both reconnect paths must clear the cached list.
  const short = { ...q, project: "lake", key: "other:question:decision", trigger: { kind: "time", until: Date.now() + 3000 } }
  await owner.order(short)
  await until(() => saved("owner").inboxSnoozes?.[0]?.key === short.key, "Missing persisted timed reminder")
  const offline = await page("owner")
  assert.deepEqual(offline.hello.me.inboxSnoozes, [short])
  offline.close()
  await until(() => Date.now() >= short.trigger.until, "Expiry clock did not advance")
  const expired = await page("owner", offline.hello.mark)
  assert.equal(expired.hello.more, true)
  assert.deepEqual(expired.hello.me.inboxSnoozes, [])
  assert.deepEqual(expired.hello.docs.user.find((u: User) => u.id === "owner").inboxSnoozes, [])
  for (const ws of sockets) ws.close()
  await app.restart()
  const restarted = await page("owner", expired.hello.mark)
  const fresh = await page("owner")
  assert.equal(fresh.hello.more, undefined)
  assert.deepEqual(fresh.hello.me.inboxSnoozes, [])
  assert.deepEqual(fresh.hello.docs.user.find((u: User) => u.id === "owner").inboxSnoozes, [])
  assert.deepEqual(saved("owner").inboxSnoozes, [short])
  assert.deepEqual(restarted.hello.me.inboxSnoozes, [])
  assert.deepEqual(restarted.hello.docs.user.find((u: User) => u.id === "owner").inboxSnoozes, [])
  assert.deepEqual(restarted.hello.me.inboxPriority, { bay: 2 })
  assert.deepEqual((await page("sam")).hello.me.inboxSnoozes, [])
  assert.equal(app.ts.get<Quest>("quest", "launch")?.questions?.[0]?.answer, "One")
  assert.deepEqual(app.ts.get<Quest>("quest", "blocked")?.behind, [1])
  for (const { id, frames } of transcripts) for (const m of frames) {
    for (const u of m.docs?.user ?? []) if (u.id !== id) assert.doesNotMatch(JSON.stringify(u), /inboxSnoozes|inboxPriority|godCaptionStyle/)
    if (m.kind === "user" && (m.doc?.id ?? m.id) !== id) assert.doesNotMatch(JSON.stringify(m), /inboxSnoozes|inboxPriority|godCaptionStyle/)
  }
  console.log("Private time reminders passed expiry, two devices, restart, answer elsewhere, replacement, revocation and raw frame checks")
} finally {
  for (const ws of sockets) ws.close()
  await app.close()
}
