import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Quest, User } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { startIchor } from "../page.ts"

const id = "work"
const at = Math.floor(Date.now() / 60_000) * 60_000
const initial: Quest = {
  id, project: project.id, n: 1, at, title: "Prepare release", goal: "Check delivery", round: 1,
  state: "paused", before: "posted", priority: "high", why: "Waiting for review",
  wait: { n: 2, key: "review", at }, events: [{ what: "posted", at }, { what: "paused", at }],
}
const first = { at: at + 86_400_000, zone: "America/Sao_Paulo" }
const second = { at: first.at + 3_600_000, zone: "Asia/Tokyo" }
const owner: User = { id: "ada", name: "Ada", email: "owner@example.com", role: "owner", at }
const guests: User[] = ["manager", "member"].map(id => ({ id, name: id, email: id + "@example.com", role: "guest", at }))
const users = [owner, ...guests]
const workspace = { ...project, members: guests.map(u => u.id), owners: ["manager"] }

const app = await startIchor({
  docs: [
    ...users.map(doc => ({ kind: "user", doc })),
    { kind: "project", doc: workspace },
    { kind: "project", doc: { ...project, id: "old", archived: at } },
    { kind: "quest", doc: initial },
    ...["old", "missing"].map(project => ({ kind: "quest", doc: { ...initial, project, id: project + "-work" } })),
  ],
  sessions: users.map(({ id, email }) => ({ token: id, user: id, email })),
})
const sockets = new Set<WebSocket>()
function disconnect() {
  for (const ws of sockets) ws.close()
  sockets.clear()
}
async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  for (const end = Date.now() + 5000; Date.now() < end; await Bun.sleep(10)) {
    const value = read()
    if (value !== undefined) return value
  }
  throw new Error("Timed out waiting for " + label)
}
async function page(user: string, since = "") {
  const ws = new WebSocket(app.url.replace(/^http/, "ws") + "/live?since=" + since,
    { headers: { cookie: "ichor=" + user, origin: app.url } } as never)
  sockets.add(ws)
  const frames: any[] = []
  ws.onmessage = e => frames.push(JSON.parse(String(e.data)))
  const hello = await waitFor(() => frames.find(m => m.hello !== undefined), "hello")
  const q: Quest = hello.docs.quest?.find((q: Quest) => q.id === id)
  assert.ok(q)
  let serial = 0
  async function send(payload: object, deny?: string) {
    const ack = "a" + ++serial
    ws.send(JSON.stringify({ order: "quest.deadline", ...payload, ack }))
    const reply = await waitFor(() => frames.find(m => m.ack === ack), ack)
    assert.equal(!!reply.wrong, !!deny, deny ?? reply.wrong)
    if (deny) console.log("Denied", deny, reply.wrong)
  }
  function privateFieldsAbsent() {
    assert.doesNotMatch(JSON.stringify(frames), /"deadline(?:Rev)?"|America\/Sao_Paulo|Asia\/Tokyo/)
  }
  return { q, frames, hello, send, privateFieldsAbsent }
}

async function stored(rev: number, value: Quest["deadline"]) {
  const raw = await waitFor(() => {
    const row = app.ts.rawCollection("quests").get(id)
    return row?.deadlineRev === rev ? row : undefined
  }, "stored revision " + rev)
  assert.deepEqual(raw.deadline, value)
  for (const [key, expected] of Object.entries(initial)) if (key !== "id") assert.deepEqual(raw[key], expected, key)
  console.log("Saved", rev, raw.deadline)
}
function restored(q: Quest, rev: number, value: Quest["deadline"]) {
  assert.equal(q.deadlineRev, rev)
  assert.deepEqual(q.deadline, value)
  console.log("Restored", rev, q.deadline)
}

try {
  const a = await page(owner.id), b = await page(owner.id)
  const manager = await page("manager"), member = await page("member")
  assert.ok(!("deadline" in a.q) && !("deadlineRev" in a.q))
  const create = { id, expectedRev: 0, deadline: first }
  await manager.send(create, "project Owner")
  await member.send(create, "Member")
  for (const target of ["old-work", "missing-work", "absent", "", 1]) await a.send({ ...create, id: target }, "target " + target)
  for (const expectedRev of [undefined, null, -1, 0.5, "0", false, Number.MAX_SAFE_INTEGER + 1])
    await a.send({ ...create, expectedRev }, "revision " + expectedRev)
  for (const deadline of [undefined, [], false, {}, { ...first, extra: 1 }, { ...first, at }, { ...first, at: first.at + 1 },
    { ...first, at: String(first.at) }, { ...first, zone: "Invalid/Place" }])
    await a.send({ ...create, deadline }, "invalid deadline")
  await a.send({ ...create, priority: "low" }, "extra field")
  await a.send(create)
  await stored(1, first)
  const delta = await waitFor(() => b.frames.find(m => m.kind === "quest" && (m.doc ?? m.set)?.deadlineRev === 1), "live save")
  assert.deepEqual((delta.doc ?? delta.set).deadline, first)
  const resumed = await page(owner.id, b.hello.mark)
  assert.equal(resumed.hello.more, true)
  restored(resumed.q, 1, first)
  const readers = [manager, member, await page("manager"), await page("member")]
  for (const reader of [manager, member]) {
    const resumedReader = await page(reader.hello.me.id, reader.hello.mark)
    assert.equal(resumedReader.hello.more, true)
    readers.push(resumedReader)
    await reader.send({ id, expectedRev: 1, deadline: null }, "non-owner clear")
  }
  await a.send({ id, expectedRev: 1, deadline: second })
  await b.send({ id, expectedRev: 1, deadline: first }, "competing edit")
  await b.send({ id, expectedRev: 1, deadline: null }, "stale clear")
  await stored(2, second)
  for (const reader of readers) reader.privateFieldsAbsent()
  disconnect()
  await app.restart()
  const back = await page(owner.id)
  restored(back.q, 2, second)
  await back.send({ id, expectedRev: 2, deadline: null })
  await stored(3, null)
  await back.send({ id, expectedRev: 2, deadline: first }, "stale resurrection")
  restored((await page(owner.id)).q, 3, null)
  disconnect()
  await app.restart()
  restored((await page(owner.id)).q, 3, null)
  const clearedReader = await page("manager")
  clearedReader.privateFieldsAbsent()
} finally {
  disconnect()
  await app.close()
}

// In-process fixtures exercise stale references and access changes between authentication and mutation.
const home = mkdtempSync("/tmp/ichor-deadline-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_OWNER: owner.email })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, saveQuiet, show, get, saveDeadline, remove } = await import("../../src/store.ts")
  const { live } = await import("../../src/auth.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { orders } = await import("../../src/orders/quest-deadline.ts")
  const { writeQuest } = await import("../../src/engine/record.ts")
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  const hash = "fixture"
  sessions.set(hash, { hash, user: owner.id, email: owner.email, via: "ts", until: Date.now() + 60_000 })
  const me = live(hash)!
  save("user", owner)
  save("project", project)
  const stale = save("quest", initial)
  const payload = { id, expectedRev: 0, deadline: first }
  const order = orders["quest.deadline"]
  assert.throws(() => order(payload, { ...me, trying: true }))
  save("user", { ...owner, role: "guest" })
  assert.throws(() => order(payload, me))
  save("user", owner)
  order(payload, me)
  const saved = get("quest", id)!
  restored(saved, 1, first)
  sessions.del(hash)
  assert.throws(() => order({ id, expectedRev: 1, deadline: null }, me))
  console.log("Denied impersonation, revoked ownership and revoked session")
  restored(writeQuest(stale, { round: 2 }), 1, first)
  assert.equal(get("quest", id)?.round, 2)
  restored(saveQuiet("quest", stale), 1, first)
  const stopped = save("quest", { ...stale, state: "stopped" })
  assert.ok(stopped.outcomeId)
  restored(stopped, 1, first)
  assert.equal(saveDeadline(id, 1, null).outcomeId, stopped.outcomeId)
  for (const replace of [save, saveQuiet, show]) restored(replace("quest", saved), 2, null)
  assert.throws(() => saveDeadline(id, 1, second))
  remove("quest", id)
  assert.throws(() => saveDeadline(id, 2, first))
  assert.equal(get("quest", id), undefined)
} finally {
  rmSync(home, { recursive: true, force: true })
}
