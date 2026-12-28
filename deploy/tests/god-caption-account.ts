import assert from "node:assert/strict"
import { forOwnerApi } from "../../src/owner-view.ts"
import type { User } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { startIchor } from "../page.ts"

const email = "owner@example.com"
const owner: User = { id: "owner", name: "Owner", email, role: "owner", at: 11, feast: 12, looked: { news: 13 }, inboxPriority: { one: 2 } }
const other: User = { id: "other", name: "Other", email, role: "owner", at: 21 }
const member: User = { id: "member", name: "Member", email: "m@example.com", role: "guest", at: 31, looked: { "w:one": 32 } }
const guest: User = { id: "guest", name: "Guest", email: "g@example.com", role: "guest", at: 41 }
const users = [owner, other, member, guest]
const app = await startIchor({
  docs: [
    ...users.map(doc => ({ kind: "user", doc })),
    { kind: "project", doc: { ...project, id: "one", members: [member.id] } },
    // /live requires membership, but only active workspaces confer the page's member role.
    { kind: "project", doc: { ...project, id: "past", archived: 42, members: [guest.id] } },
  ],
  sessions: [
    ...users.map(({ id, email }) => ({ token: id, user: id, email })),
    { token: "phone", user: member.id, email: member.email },
  ],
})

async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  for (const end = Date.now() + 5000; Date.now() < end; await Bun.sleep(10)) {
    const value = read()
    if (value !== undefined) return value
  }
  throw new Error("Timed out waiting for " + label)
}

const sockets: WebSocket[] = []
const privacy: (() => void)[] = []
async function page(token: string, since: string | null = "") {
  const url = app.url.replace(/^http/, "ws") + "/live" + (since === null ? "" : "?since=" + since)
  const ws = new WebSocket(url, { headers: { cookie: "ichor=" + token, origin: app.url } } as never)
  sockets.push(ws)
  const frames: any[] = []
  ws.onmessage = event => frames.push(JSON.parse(String(event.data)))
  const hello = await waitFor(() => frames.find(m => m.hello !== undefined), "hello")
  const id = hello.me.id
  const user: User | undefined = hello.docs.user?.find((u: User) => u.id === id)
  assert.ok(user, "expected own user in snapshot or missed writes")
  assert.equal(hello.me.godCaptionStyle, user.godCaptionStyle)
  privacy.push(() => {
    for (const u of hello.docs.user) if (u.id !== id) assert.ok(!("godCaptionStyle" in u))
    for (const m of frames) if (m.kind === "user" && (m.doc?.id ?? m.id) !== id)
      assert.doesNotMatch(JSON.stringify(m), /godCaptionStyle/)
  })
  let serial = 0
  async function order(payload: object, denied = false) {
    const ack = "a" + ++serial
    ws.send(JSON.stringify({ order: "god.captionStyle", ...payload, ack }))
    const result = await waitFor(() => frames.find(m => m.ack === ack), ack)
    assert.equal(!!result.wrong, denied, JSON.stringify({ payload, result }))
  }
  function live(style: NonNullable<User["godCaptionStyle"]>) {
    return waitFor(() => frames.find(m => m.kind === "user" && (m.doc?.id ?? m.id) === id
      && (m.doc ?? m.set)?.godCaptionStyle === style), id + " live " + style)
  }
  return { hello, user, order, live }
}

try {
  const a = await page(owner.id), b = await page(other.id), legacy = await page(other.id, null)
  const desktop = await page(member.id), phone = await page("phone"), g = await page(guest.id)
  assert.equal(desktop.hello.me.role, "member")
  assert.equal(g.hello.me.role, "guest")
  assert.deepEqual(g.hello.docs.project, [])
  for (const p of [a, b, desktop, phone, g]) assert.ok(!("godCaptionStyle" in p.user))

  for (const style of [undefined, null, "", "Flag", "side", 0, true, {}, ["flag"]])
    await desktop.order({ style }, true)
  await desktop.order({ style: "flag", extra: null }, true)
  await g.order({ style: "flag", id: member.id }, true)
  await a.order({ style: "flag", user: member.id }, true)
  for (const u of users) assert.deepEqual((await page(u.id)).user, u)

  await desktop.order({ style: "flag" })
  await phone.live("flag")
  const missed = await page("phone", phone.hello.mark)
  assert.equal(missed.hello.more, true)
  assert.deepEqual(missed.user, { ...member, godCaptionStyle: "flag" })
  const switched = await page(guest.id, missed.hello.mark)
  assert.ok(!switched.hello.more)
  assert.deepEqual(switched.user, guest)
  await g.order({ style: "flag" })
  await g.live("flag")
  await phone.order({ style: "fold" })
  await desktop.live("fold")
  assert.deepEqual((await page(member.id)).user, { ...member, godCaptionStyle: "fold" })

  await b.order({ style: "flag" })
  await b.live("flag")
  await legacy.live("flag")
  await a.order({ style: "flag" })
  await a.live("flag")
  const delta = await page(owner.id, a.hello.mark)
  assert.equal(delta.hello.more, true)
  assert.equal(delta.user.godCaptionStyle, "flag")
  assert.ok(delta.hello.docs.user.some((u: User) => u.id === member.id))
  const saved = await page(owner.id)
  assert.deepEqual(saved.user, { ...owner, godCaptionStyle: "flag" })
  assert.ok(!("godCaptionStyle" in forOwnerApi("user", saved.user)))
  const login = await fetch(app.url + "/open/" + app.key, { redirect: "manual" })
  assert.equal(login.status, 303)
  const token = login.headers.get("set-cookie")?.match(/^ichor=([^;]+)/)?.[1]
  assert.ok(token)
  const signedIn = await page(token)
  assert.ok(signedIn.user.seen)
  assert.deepEqual(signedIn.user, { ...saved.user, seen: signedIn.user.seen })
  await waitFor(() => app.ts.get<User>("user", owner.id)?.seen, "saved sign-in")
  for (const ws of sockets) ws.close()
  await app.restart()
  for (const u of [signedIn.user, other, member, guest]) {
    const restored = await page(u.id)
    assert.deepEqual(restored.user, { ...u, godCaptionStyle: u.id === member.id ? "fold" : "flag" })
    assert.ok(!("godCaptionStyle" in forOwnerApi("user", restored.user)))
  }
  for (const check of privacy) check()
  console.log("God caption style passed for owners, member and guest across sessions, reset, private feeds, sign-in and restart")
} finally {
  for (const ws of sockets) ws.close()
  await app.close()
}
