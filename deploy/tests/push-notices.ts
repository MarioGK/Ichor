/** Real device, session, retry and receipt tables. Only the push transport and clock are simulated. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { PushPayload } from "../../src/push.ts"
import type { Docs, Message } from "../../src/types.ts"
import type { send } from "../../src/webpush.ts"

const home = mkdtempSync("/tmp/ichor-push-notices-")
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
  const queue = privateTable("push_queue")
  const told = privateTable("push_told")
  const endpoint = (name: string) => "https://fcm.googleapis.com/fcm/send/" + name
  const me = (id: string) => auth.live(auth.sha(id))!
  const device = (name: string) => auth.sha(endpoint(name))
  const wait = push.WAIT_MS
  const hour = 3_600_000
  let now = Date.UTC(2024, 5, 10, 12)
  type Hit = { endpoint: string; payload: PushPayload }
  async function flush(ms = 0, failKey?: string) {
    now += ms
    const hits: Hit[] = []
    const record: typeof send = async (sub, body) => {
      const payload: PushPayload = JSON.parse(String(body))
      hits.push({ endpoint: sub.endpoint, payload })
      return failKey && "keys" in payload && payload.keys?.includes(failKey) ? 503 : 201
    }
    await push.flushOnce(now, record)
    return hits
  }
  async function silent(ms = 0) {
    assert.deepEqual(await flush(ms), [])
  }
  function exact(hits: Hit[], id: string) {
    const key = "ask:" + id
    const matches = hits.filter(h => "keys" in h.payload && h.payload.keys?.includes(key))
    assert.deepEqual(matches.map(h => h.endpoint), [endpoint("owner")])
    const alert = matches[0]!.payload
    assert(!("close" in alert))
    assert.equal(alert.kind, "needs")
    assert.deepEqual(alert.keys, [key])
    assert.equal(alert.url, "/inbox/" + encodeURIComponent(id))
    assert.equal(alert.tag, push.needTag(key))
    return alert
  }
  async function tap(user: string, id: string, action: string) {
    const response = await push.route(new Request(origin + "/push/answer", {
      method: "POST", headers: { cookie: "__Host-ichor=" + user, origin, "content-type": "application/json" },
      body: JSON.stringify({ endpoint: endpoint(user), key: "ask:" + id, action }),
    }), "answer", true, false)
    assert.equal(response.status, 200)
    return await response.json() as { ok: boolean; url?: string }
  }
  function notice(id: string, kind: NonNullable<Message["notice"]>["kind"] = "request", ownerOnly = true) {
    return store.save("message", {
      id, project: "p", from: "god", ownerOnly, notice: { kind }, at: now,
      text: "Which shape? @ann @lee", asks: kind === "request", answers: ["Round", "Square"],
    })
  }
  const kinds = ["project", "user", "quest", "message"] as const
  const tables = ["sessions", "push_devices", "push_queue", "push_told", "push_seen", "push_closes"]
  const target = "reply-bed/one-notice"
  if (process.argv.includes("--restore")) {
    const saved = await Bun.stdin.json() as {
      now: number; action: string
      docs: { [K in typeof kinds[number]]: Docs[K][] }
      rows: Record<string, [string, Record<string, unknown>][]>
    }
    now = saved.now
    for (const k of kinds) for (const doc of saved.docs[k]) store.saveQuiet(k, doc)
    store.savePeople("p", ["ann", "lee"], [], ["lee"])
    for (const name of tables) for (const [id, row] of saved.rows[name]!) privateTable(name).set(id, row)
    await push.start(false, () => now)
    store.save("message", store.get("message", target)!)
    await silent(wait)
    for (const user of ["ann", "lee"]) assert.deepEqual(await tap(user, target, saved.action), { ok: false, url: "/" })
    assert.equal((await tap("owner", target, "0")).ok, false)
    assert.deepEqual(await tap("owner", target, saved.action), { ok: true })
    assert.equal((await tap("owner", target, saved.action)).ok, false)
    assert.deepEqual(store.all("message").filter(m => m.re?.message === target).map(m => [m.by, m.text]), [["owner", "Round"]])
    assert.deepEqual(await flush(), [{ endpoint: endpoint("owner"), payload: {
      close: true, tags: [push.needTag("ask:" + target)], badge: 0,
    } }])
    await silent(24 * hour)
    console.log("Restart and replay kept one receipt and one owner answer.")
  } else {
    store.save("project", {
      id: "p", name: "Garden", url: "https://example.invalid/garden.git", branch: "main",
      rule: "any", servers: [], push: "ask", members: ["ann", "lee"],
      models: { god: "a/m", leader: "a/m", party: "a/m", judge: "a/m", helper: "a/m" },
    })
    for (const id of ["owner", "ann", "lee"]) {
      const email = id + "@example.com", hash = auth.sha(id)
      store.save("user", { id, email, name: id, role: id === "owner" ? "owner" : "guest", at: now })
      privateTable("sessions").set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 86_400_000 })
    }
    store.savePeople("p", ["ann", "lee"], [], ["lee"])
    assert.deepEqual(store.get("project", "p")!.owners, ["lee"])
    await push.start(false, () => now)
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
    const p256dh = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url")
    for (const name of ["owner", "ann", "lee", "muted", "visible", "off"]) {
      const user = me(name === "ann" || name === "lee" ? name : "owner")
      await push.subscribe(user, {
        endpoint: endpoint(name), p256dh, auth: Buffer.alloc(16, 1).toString("base64url"), tz: "UTC", v: 2,
        prefs: { needs: name !== "muted", live: name === "owner", called: true },
      }, now)
    }
    push.unsubscribe(me("owner"), endpoint("off"))
    push.look(me("owner"), endpoint("visible"), true, {})
    // Simulate old, member-readable records as well as today's private notices.
    for (const kind of ["message", "progress", "warning", "request"] as const) {
      const m = notice("legacy-" + kind, kind, false)
      assert.equal(queue.all().length, 0)
      for (const name of ["ann", "lee"]) {
        const tag = "call-p"
        queue.set(device(name) + "\0" + tag, { device: device(name), tag, kind: "called", due: now, tries: 1,
          payload: JSON.stringify({ ref: "called", id: m.id }) })
      }
      await silent()
      await silent(wait)
      assert.equal(queue.all().length, 0)
      store.remove("message", m.id)
      if (kind !== "request") notice("private-" + kind, kind)
    }
    await silent(wait)
    const early = notice("early")
    await silent()
    store.save("message", { ...early, asks: false })
    await silent(wait)
    const cancelled = notice("cancelled")
    await silent()
    store.remove("message", cancelled.id)
    await silent(wait)

    now = Date.UTC(2024, 5, 10, 23)
    const first = notice("first")
    const second = notice("second")
    for (const id of ["plain-one", "plain-two"]) store.save("message", {
      id, project: "p", from: "god", asks: true, text: "Which bed?", at: now,
    })
    await silent()
    store.save("quest", { id: "live", n: 1, project: "p", by: "owner", title: "Flowers", goal: "Plant",
      state: "delivered", round: 1, at: now, ended: now, events: [{ at: now, what: "delivered" }] })
    await silent(8 * hour - 1)
    const morning = await flush(1, "ask:first")
    assert.deepEqual(morning.map(h => h.endpoint), Array(3).fill(endpoint("owner")))
    const failed = exact(morning, first.id)
    const other = exact(morning, second.id)
    const summary = morning.find(h => "tag" in h.payload && h.payload.tag === "needs")!.payload
    assert(!("close" in summary))
    assert.deepEqual(summary.keys?.slice().sort(), ["ask:plain-one", "ask:plain-two"])
    assert.match(summary.body, /Flowers/)
    const received = (key: string) => told.has(device("owner") + "\0" + key)
    assert(!received("ask:first") && received("ask:second") && received("live:live"))
    await silent(29_999)
    const retry = await flush(1)
    assert.equal(retry.length, 1)
    assert.deepEqual(exact(retry, first.id), failed)
    await silent()
    store.remove("message", "plain-one")
    await silent()
    store.remove("message", "plain-two")
    store.remove("message", first.id)
    store.save("message", { id: "elsewhere", project: "p", from: "you", by: "owner", text: "Square",
      re: { message: second.id, from: "god", text: second.text }, at: now })
    const closes = await flush()
    assert.equal(closes.length, 1)
    const close = closes[0]!.payload
    assert("close" in close)
    assert.deepEqual(close.tags.sort(), ["needs", failed.tag, other.tag].sort())
    assert.equal(close.badge, 0)
    assert.equal((await tap("owner", second.id, other.actions![0]!.action)).ok, false)

    const withdrawn = notice("withdrawn")
    await silent()
    const attempt = await flush(wait, "ask:withdrawn")
    assert.equal(attempt.length, 1)
    exact(attempt, withdrawn.id)
    store.save("message", { ...withdrawn, notice: { kind: "warning" }, asks: false })
    await silent(30_000)
    assert(!received("ask:withdrawn"))
    assert.equal(queue.all().length, 0)

    const settled = notice("reply-settled-before-retry-notice")
    await silent()
    const pending = await flush(wait, "ask:" + settled.id)
    assert.equal(pending.length, 1)
    const stale = exact(pending, settled.id)
    store.save("message", { id: "answered", project: "p", from: "you", by: "owner", text: "Square",
      re: { message: settled.id, from: "god", text: settled.text }, at: now })
    await silent(30_000)
    assert.equal(queue.all().length, 0)
    assert.equal((await tap("owner", settled.id, stale.actions![0]!.action)).ok, false)

    notice(target)
    assert.equal(push.currentNeeds().find(n => n.message === target)?.url, "/#inbox/" + encodeURIComponent(target))
    await silent()
    store.save("quest", { ...store.get("quest", "live")!, id: "another", n: 2, title: "Seeds", at: now, ended: now })
    const live = await flush()
    assert.equal(live.length, 1)
    assert.equal(live[0]!.endpoint, endpoint("owner"))
    assert("kind" in live[0]!.payload && live[0]!.payload.kind === "live")
    await silent(wait - 1)
    const due = await flush(1)
    assert.equal(due.length, 1)
    const alert = exact(due, target)
    assert.deepEqual(alert.actions?.map(a => a.title), ["Round", "Square"])
    push.look(me("owner"), endpoint("visible"), false)
    await silent()
    push.unsubscribe(me("owner"), endpoint("visible"))
    const reminder = await flush(24 * hour)
    assert.equal(reminder.length, 1)
    assert.deepEqual(exact(reminder, target), alert)
    await silent(24 * hour)
    const snapshot = {
      now, action: alert.actions![0]!.action,
      docs: Object.fromEntries(kinds.map(k => [k, store.all(k)])),
      rows: Object.fromEntries(tables.map(name => [name, privateTable(name).entries()])),
    }
    push.stop()
    const child = Bun.spawnSync([process.execPath, import.meta.path, "--restore"], {
      stdin: Buffer.from(JSON.stringify(snapshot)), stdout: "inherit", stderr: "inherit",
    })
    assert.equal(child.exitCode, 0)
    console.log("Private requests kept exact destinations and independent retries alongside grouped work and deliveries.")
  }
  push.stop()
} finally {
  rmSync(home, { recursive: true, force: true })
}
