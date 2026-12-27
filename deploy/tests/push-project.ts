/** Two Q1s, real session and receipt tables, no external store or push service. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { AlertPayload, PushPayload } from "../../src/push.ts"
import type { Docs } from "../../src/types.ts"
import type { send } from "../../src/webpush.ts"

const home = mkdtempSync("/tmp/ichor-push-project-")
const origin = "https://ichor.example.test"
process.env.ICHOR_HOME = home
process.env.ICHOR_OWNER = "owner@example.com"
process.env.ICHOR_ORIGIN = origin
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_PUSH_WAIT_MS

try {
  const auth = await import("../../src/auth.ts")
  const store = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const push = await import("../../src/push.ts")
  const users = ["owner", "ann"] as const
  const endpoint = (id: string) => "https://fcm.googleapis.com/fcm/send/" + id
  const hits: { endpoint: string; payload: PushPayload }[] = []
  let now = Date.UTC(2024, 5, 10, 12)
  const record: typeof send = async (sub, body) => {
    hits.push({ endpoint: sub.endpoint, payload: JSON.parse(String(body)) })
    return 201
  }
  async function flush(ms = 0) {
    now += ms
    await push.flushOnce(now, record)
    return hits.splice(0)
  }
  async function tap(id: string, key: string, action: string) {
    const response = await push.route(new Request(origin + "/push/answer", {
      method: "POST", headers: { cookie: "__Host-ichor=" + id, origin, "content-type": "application/json" },
      body: JSON.stringify({ endpoint: endpoint(id), key, action }),
    }), "answer", true, false)
    assert.equal(response.status, 200)
    return await response.json() as { ok: boolean; url?: string }
  }
  const kinds = ["project", "user", "quest", "message"] as const
  const tables = ["sessions", "push_devices", "push_seen", "push_told", "push_queue", "push_closes"]
  type Snapshot = {
    now: number
    docs: { [K in typeof kinds[number]]: Docs[K][] }
    rows: Record<string, [string, Record<string, unknown>][]>
    action: string
    westKey: string
    westAction: string
    tag: string
  }
  if (process.argv.includes("--restore")) {
    const saved = await Bun.stdin.json() as Snapshot
    now = saved.now
    for (const kind of kinds) for (const doc of saved.docs[kind]) store.saveQuiet(kind, doc)
    for (const table of tables) for (const [id, row] of saved.rows[table]!) privateTable(table).set(id, row)
    await push.start(false, () => now)
    assert.deepEqual(await flush(push.WAIT_MS), [], "Recorded alerts must survive a process restart")
    assert.equal((await tap("ann", "ask:east-ask", saved.action)).ok, false)
    assert.deepEqual(store.all("message").filter(m => m.from === "you" && m.by === "ann").map(m => [m.project, m.re?.message, m.text]),
      [["east", "east-ask", "Round"]])
    assert.deepEqual(push.needsFor(auth.live(auth.sha("ann"))!).map(n => n.message), ["west-ask"])

    const reply = store.all("message").find(m => m.by === "ann")!
    store.save("message", { id: "wrong-reply", project: "west", from: "you", by: "owner", text: "Wrong workspace",
      re: { message: reply.id, from: "you", text: reply.text }, at: now })
    assert.deepEqual(await flush(), [], "Cross-workspace replies cannot call a member")
    store.save("message", { id: "withdrawn", project: "east", from: "you", by: "owner", text: "@ann Private", at: now })
    store.savePeople("east", [], [])
    assert.deepEqual(await flush(), [], "Membership revoked before the first dispatch")
    store.savePeople("east", ["ann"], [])
    const east = store.get("quest", "opaque-a")!
    store.save("quest", { ...east, state: "delivered", ended: now })
    store.save("quest", { ...east, state: "delivered", ended: now, by: "owner" })
    assert.deepEqual(await flush(), [], "A queued delivery must still be the member's wish")
    const west = store.get("quest", "opaque-b")!
    store.save("quest", { ...west, state: "delivered", ended: now })
    store.save("message", { id: "mention", project: "west", from: "you", by: "owner", text: "@ann West only", at: now })
    assert.equal(privateTable("push_queue").all().length, 2)
    const attempts: string[] = []
    await push.flushOnce(now, async sub => {
      attempts.push(sub.endpoint)
      return 503
    })
    assert.deepEqual(attempts, [endpoint("ann"), endpoint("ann")])
    store.savePeople("west", [], [])
    assert.deepEqual(await flush(30_000), [{ endpoint: endpoint("ann"), payload: { close: true, tags: [saved.tag], badge: 0 } }])
    const denied = { ok: false, url: "/" }
    assert.deepEqual(await tap("ann", "ask:west-ask", saved.westAction), denied)
    assert.deepEqual(await tap("ann", saved.westKey, "0"), denied)
    store.save("message", { ...store.get("message", "east-ask")!, ownerOnly: true })
    assert.deepEqual(await tap("ann", "ask:east-ask", saved.action), denied)
    store.save("project", { ...store.get("project", "west")!, archived: now })
    assert.deepEqual(await tap("owner", "ask:west-ask", saved.action), denied)
    assert.deepEqual(await flush(), [])
    console.log("Restart kept one reply and the other Q1 open. Revocation blocked queued alerts and identifying fallbacks.")
  } else {
    for (const id of ["east", "west"]) store.save("project", {
      id, name: id === "east" ? "Garden" : "Harbor", url: `https://example.invalid/${id}.git`, branch: "main",
      rule: "any", servers: [], push: "ask", members: ["ann"],
      models: { god: "a/m", leader: "a/m", party: "a/m", judge: "a/m", helper: "a/m" },
    })
    await push.start(false, () => now)
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
    const p256dh = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url")
    for (const id of users) {
      const email = id + "@example.com", hash = auth.sha(id)
      store.save("user", { id, email, name: id, role: id === "owner" ? "owner" : "guest", at: now })
      privateTable("sessions").set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 86_400_000 })
      await push.subscribe(auth.live(hash)!, {
        endpoint: endpoint(id), p256dh, auth: Buffer.alloc(16, 1).toString("base64url"), tz: "UTC", v: 2,
      }, now)
    }
    async function stuck(project: string, id: string, name: string) {
      const q = store.save("quest", {
        id, n: 1, project, by: "ann", title: name, goal: name, state: "stuck", round: 1, at: now,
        events: [{ at: now, what: "stuck" }],
      })
      assert.deepEqual(await flush(), [])
      const alerts = await flush(push.WAIT_MS)
      assert.deepEqual(alerts.map(a => a.endpoint), users.map(endpoint))
      const key = push.currentNeeds().find(n => n.quest === id)!.key
      for (const { payload } of alerts) {
        assert(!("close" in payload))
        assert.equal(payload.url, "/" + name.toLowerCase() + "/1")
        assert.deepEqual(payload.keys, [key])
        assert.equal(payload.tag, push.needTag(key))
        assert(payload.title.includes(name))
      }
      return { q, key }
    }
    const a = await stuck("east", "opaque-a", "Garden")
    const b = await stuck("west", "opaque-b", "Harbor")
    assert.notEqual(a.key, b.key)
    store.save("quest", { ...a.q, state: "working" })
    assert.deepEqual(await flush(), users.map(id => ({
      endpoint: endpoint(id), payload: { close: true, tags: [push.needTag(a.key)], badge: 1 },
    })))
    assert.deepEqual(await tap("ann", a.key, "0"), { ok: false, url: "/garden/1" })
    assert.equal(store.get("quest", b.q.id)?.state, "stuck")
    store.save("quest", { ...b.q, state: "working" })
    assert.deepEqual(await flush(), users.map(id => ({
      endpoint: endpoint(id), payload: { close: true, tags: [push.needTag(b.key)], badge: 0 },
    })))

    async function ask(project: string, quest: string, name: string): Promise<AlertPayload> {
      store.save("message", { id: project + "-ask", project, quest, from: "god", asks: true, to: "ann",
        text: "Which shape?", answers: ["Round", "Square"], at: now })
      assert.deepEqual(await flush(), [])
      const alerts = await flush(push.WAIT_MS)
      assert.deepEqual(alerts.map(a => a.endpoint), [endpoint("ann")])
      const payload = alerts[0]!.payload
      assert(!("close" in payload))
      assert.equal(payload.url, `/${name}/chat/${project}-ask`)
      assert.deepEqual(payload.keys, ["ask:" + project + "-ask"])
      return payload
    }
    const east = await ask("east", a.q.id, "garden")
    const west = await ask("west", b.q.id, "harbor")
    const action = east.actions![0]!.action
    assert.equal((await tap("owner", "ask:east-ask", action)).ok, false)
    assert.equal((await tap("ann", "ask:west-ask", action)).ok, false)
    assert.deepEqual(await tap("ann", "ask:east-ask", action), { ok: true })
    assert.deepEqual(await flush(), [{ endpoint: endpoint("ann"), payload: { close: true, tags: [east.tag], badge: 1 } }])
    // Reproduce a restart after recording delivery but before deleting an old queue row.
    store.save("message", { id: "east-call", project: "east", from: "you", by: "owner", text: "@ann Ready", at: now })
    const pending = privateTable("push_queue").entries()
    assert.equal(pending.length, 1)
    const called = await flush()
    assert.deepEqual(called.map(send => send.endpoint), [endpoint("ann")])
    assert.deepEqual(called.map(send => "url" in send.payload && send.payload.url), ["/garden/chat/east-call"])
    for (const [id, row] of pending) privateTable("push_queue").set(id, row)
    const snapshot = {
      now, action, westKey: b.key, westAction: west.actions![0]!.action, tag: west.tag,
      docs: Object.fromEntries(kinds.map(kind => [kind, store.all(kind)])),
      rows: Object.fromEntries(tables.map(name => [name, privateTable(name).entries()])),
    }
    push.stop()
    const child = Bun.spawnSync([process.execPath, import.meta.path, "--restore"], {
      stdin: Buffer.from(JSON.stringify(snapshot)), stdout: "inherit", stderr: "inherit",
    })
    assert.equal(child.exitCode, 0)
    console.log("Both devices received distinct Q1 links and independent closes. Only the addressed member could reply.")
  }
  push.stop()
} finally {
  rmSync(home, { recursive: true, force: true })
}
