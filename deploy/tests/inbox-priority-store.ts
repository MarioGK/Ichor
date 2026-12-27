import assert from "node:assert/strict"
import type { User } from "../../src/types.ts"
import { forOwnerApi } from "../../src/owner-view.ts"
import { project } from "../made-up.ts"
import { startIchor } from "../page.ts"

const email = "owner@example.com"
const owner: User = { id: "owner", name: "Owner", email, role: "owner", at: 11, feast: 12, looked: { news: 13 } }
const other: User = { id: "other", name: "Other", email, role: "owner", at: 21 }
const member: User = { id: "member", name: "Member", email: "m@example.com", role: "guest", at: 31 }
const users = [owner, other, member]
const app = await startIchor({
  docs: [
    ...users.map(doc => ({ kind: "user", doc })),
    { kind: "project", doc: { ...project, id: "one", members: [member.id] } },
    { kind: "project", doc: { ...project, id: "two" } },
  ],
  sessions: users.map(({ id, email }) => ({ token: id, user: id, email })),
})

const sockets = new Set<WebSocket>()
async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  for (const end = Date.now() + 5000; Date.now() < end; await Bun.sleep(10)) {
    const value = read()
    if (value !== undefined) return value
  }
  throw new Error("Timed out waiting for " + label)
}

async function page(token: string, since: string | null = "") {
  const url = app.url.replace(/^http/, "ws") + "/live" + (since === null ? "" : "?since=" + since)
  const ws = new WebSocket(url, { headers: { cookie: "ichor=" + token, origin: app.url } } as never)
  sockets.add(ws)
  const frames: any[] = []
  ws.onmessage = event => frames.push(JSON.parse(String(event.data)))
  const hello = await waitFor(() => frames.find(m => m.hello !== undefined), "hello")
  const user = (id: string): User => hello.docs.user.find((u: User) => u.id === id)
  let serial = 0
  async function order(payload: object, denied = false) {
    const ack = "a" + ++serial
    ws.send(JSON.stringify({ order: "inbox.priority", ...payload, ack }))
    const result = await waitFor(() => frames.find(m => m.ack === ack), ack)
    assert.equal(!!result.wrong, denied, JSON.stringify({ payload, result }))
  }
  function checkPrivacy() {
    for (const u of hello.docs.user) if (u.id !== hello.me.id) assert.ok(!("inboxPriority" in u))
    for (const m of frames) if (m.kind === "user" && (m.doc?.id ?? m.id) !== hello.me.id)
      assert.doesNotMatch(JSON.stringify(m), /inboxPriority/)
  }
  return { hello, user, frames, order, checkPrivacy }
}

try {
  const a = await page(owner.id), b = await page(other.id), guest = await page(member.id)
  const legacy = await page(other.id, null)
  await guest.order({ project: "one", priority: 2 }, true)
  for (const priority of [undefined, null, true, "1", -1, 0.5, 3, {}, []])
    await a.order({ project: "one", priority }, true)
  for (const project of [undefined, "", "missing", 1, ["one"]])
    await a.order({ project, priority: 1 }, true)
  await a.order({ project: "one", priority: 2, user: other.id }, true)
  assert.ok(!a.frames.some(m => m.kind === "user" && (m.doc ?? m.set)?.inboxPriority))

  await a.order({ project: "one", priority: 1 })
  await b.order({ project: "one", priority: 2 })
  await a.order({ order: "look", project: "one", at: 42 })
  await a.order({ project: "two", priority: 2 })
  const both = await page(owner.id)
  assert.deepEqual(both.user(owner.id).inboxPriority, { one: 1, two: 2 })
  both.checkPrivacy()
  await a.order({ project: "one", priority: 2 })
  await a.order({ project: "two", priority: 0 })
  const snapshot = await page(owner.id)
  assert.deepEqual(snapshot.user(owner.id), { ...owner, looked: { news: 13, "w:one": 42 }, inboxPriority: { one: 2 } })
  assert.ok(!("inboxPriority" in forOwnerApi("user", snapshot.user(owner.id))))
  const switched = await page(other.id, snapshot.hello.mark)
  assert.ok(!switched.hello.more)
  assert.deepEqual(switched.user(other.id), { ...other, inboxPriority: { one: 2 } })
  assert.ok(!("inboxPriority" in switched.user(member.id)))
  await a.order({ project: "one", priority: 0 })
  const reset = await waitFor(() => snapshot.frames.find(m => m.kind === "user" && (m.doc?.id ?? m.id) === owner.id), "live reset")
  assert.deepEqual((reset.doc ?? reset.set).inboxPriority, {})
  const resumed = await page(owner.id, snapshot.hello.mark)
  assert.equal(resumed.hello.more, true)
  assert.deepEqual(resumed.user(owner.id).inboxPriority, {})
  await a.order({ project: "two", priority: 1 })
  const login = await fetch(app.url + "/open/" + app.key, { redirect: "manual" })
  assert.equal(login.status, 303)
  const token = login.headers.get("set-cookie")?.match(/^ichor=([^;]+)/)?.[1]
  assert.ok(token)
  const signedIn = await page(token)
  assert.deepEqual(signedIn.hello.me.inboxPriority, { two: 1 })
  assert.deepEqual(signedIn.hello.me.looked, { news: 13, "w:one": 42 })
  assert.equal(signedIn.hello.me.feast, 12)
  await waitFor(() => app.ts.get<User>("user", owner.id)?.seen, "saved sign-in")
  for (const p of [a, b, guest, legacy, snapshot, switched, resumed, signedIn]) p.checkPrivacy()
  for (const ws of sockets) ws.close()
  await app.restart()
  const restored = await page(owner.id), second = await page(other.id)
  assert.deepEqual(restored.user(owner.id), signedIn.user(owner.id))
  assert.deepEqual(second.user(other.id), switched.user(other.id))
  restored.checkPrivacy()
  second.checkPrivacy()
  console.log("Inbox priorities: owner-only writes, isolated snapshots and changes, live reset, sign-in and restart passed")
} finally {
  for (const ws of sockets) ws.close()
  await app.close()
}
