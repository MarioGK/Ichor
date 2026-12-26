/** Real store, sessions and push routes, with a clock and sender under our control. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { AlertPayload, PushPayload } from "../../src/push.ts"
import type { Quest } from "../../src/types.ts"
import type { send } from "../../src/webpush.ts"

const home = mkdtempSync("/tmp/ichor-push-current-")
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
  const push = await import("../../src/push.ts")
  const hour = 3_600_000
  const day = Date.UTC(2024, 5, 10)
  let now = day + 12 * hour
  const project = store.save("project", {
    id: "p1", name: "Garden", url: "https://example.invalid/garden.git", branch: "main",
    rule: "any", servers: [], push: "ask", members: ["ann"],
    models: { god: "a/m", leader: "a/m", party: "a/m", judge: "a/m", helper: "a/m" },
  })
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
  const p256dh = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url")
  async function device(id: string, role: "owner" | "guest") {
    const email = id + "@example.com"
    store.save("user", { id, name: id, email, role, at: now })
    const token = "session-" + id
    const hash = auth.sha(token)
    auth.db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", [hash, id, email, "ts", Date.now() + 86_400_000])
    const endpoint = "https://fcm.googleapis.com/fcm/send/" + id
    const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url")
    await push.subscribe(auth.live(hash)!, { endpoint, p256dh, auth: secret, tz: "UTC", v: 2 }, now)
    return { endpoint, cookie: "__Host-ichor=" + token, hash }
  }

  await push.start(false, () => now)
  const owner = await device("owner", "owner")
  const member = await device("ann", "guest")
  type Device = typeof owner
  const seen = auth.db.query<{ at: number }, [string]>("SELECT at FROM push_seen WHERE key = ?")
  const hits: { endpoint: string; payload: PushPayload }[] = []
  const record: typeof send = async (sub, body) => {
    hits.push({ endpoint: sub.endpoint, payload: JSON.parse(String(body)) })
    return 201
  }
  async function flush(at = now) {
    now = at
    await push.flushOnce(now, record)
    return hits.splice(0)
  }
  async function silent(at = now) {
    assert.deepEqual(await flush(at), [], "Unexpected push at " + new Date(now).toISOString())
  }
  async function alert(who: Device, at: number): Promise<AlertPayload> {
    const rows = await flush(at)
    assert.deepEqual(rows.map(r => r.endpoint), [who.endpoint])
    const payload = rows[0]!.payload
    assert(!("close" in payload))
    assert.equal(payload.kind, "needs")
    return payload
  }
  async function close(who: Device, tag: string) {
    assert.deepEqual(await flush(), [{ endpoint: who.endpoint, payload: { close: true, tags: [tag], badge: 0 } }])
    await silent()
  }

  let quest: Quest = {
    id: "disk", n: 1, project: project.id, title: "Grow", goal: "Grow", state: "working",
    round: 1, at: now, events: [{ at: now, what: "posted" }],
  }
  function disk(full: boolean) {
    const why = full ? "The disk is full on every server. Free some space." : undefined
    quest = store.save("quest", {
      ...quest, why,
      events: [...quest.events!, full ? { at: now, what: "waits", cause: "owner", why } : { at: now, what: "on" }],
    })
  }
  disk(true)
  await silent()
  const first = push.currentNeeds()[0]!.key
  assert.equal(seen.get(first)?.at, now)
  await silent(now + 30_000)
  disk(false)
  assert.equal(seen.get(first), null, "Settlement between flushes must forget an untold wait")
  now += hour
  async function newWait() {
    disk(true)
    const start = now
    const key = push.currentNeeds()[0]!.key
    await silent()
    await silent(start + 30_000)
    await silent(start + 119_999)
    assert.equal(seen.get(key)?.at, start)
    const sent = await alert(owner, start + 120_000)
    assert.deepEqual(sent.keys, [key])
    assert.match(sent.title, /free disk space/)
    await silent()
    return sent
  }
  const initial = await newWait()
  await silent(day + 23 * hour)
  await silent(day + 31 * hour - 1)
  const reminder = await alert(owner, day + 31 * hour)
  assert.equal(reminder.tag, initial.tag)
  await silent(day + 55 * hour)
  disk(false)
  await close(owner, initial.tag)
  now += 60_000
  disk(true)
  await silent()
  await silent(now + 120_000)
  await silent(now + hour)
  disk(false)
  await silent()
  now += 8 * hour
  const renewed = await newWait()
  await silent(day + 79 * hour - 1)
  assert.equal((await alert(owner, day + 79 * hour)).tag, renewed.tag)
  await silent(day + 103 * hour)
  now = day + 117 * hour
  quest = store.save("quest", {
    ...quest, why: "Waiting for room",
    events: [...quest.events!, { at: now, what: "waits", cause: "room" }],
  })
  await close(owner, renewed.tag)
  now += 58 * 60_000
  disk(false)
  await silent()
  now += 8 * hour
  // Allow the 06:00 alert so the one-hour threshold falls exactly at morning.
  push.setPrefs(auth.live(owner.hash)!, owner.endpoint, { quiet: false })
  const returned = await newWait()
  assert.notEqual(returned.tag, renewed.tag)
  const morning = now + hour
  await silent(morning - 1)
  assert.equal((await alert(owner, morning)).tag, returned.tag)
  await silent(morning + 24 * hour)
  disk(false)
  await close(owner, returned.tag)
  push.setPrefs(auth.live(owner.hash)!, owner.endpoint, { quiet: true })
  console.log("Disk waits restart at zero, send at 120 seconds and remind once per cycle.")

  function ask(id: string, to?: string, text = "Round or square?", answers = ["Round", "Square"]) {
    return store.save("message", { id, project: project.id, from: "god", asks: true, to, text, answers, at: now })
  }
  async function tap(who: Device, payload: AlertPayload, action: string) {
    const response = await push.route(new Request(origin + "/push/answer", {
      method: "POST",
      headers: { cookie: who.cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ endpoint: who.endpoint, key: payload.keys![0], action }),
    }), "answer", true, false)
    assert.equal(response.status, 200)
    return (await response.json() as { ok: boolean }).ok
  }
  const replies = () => store.all("message").filter(m => m.from === "you").map(m => [m.project, m.by, m.text])

  const gone = ask("removed", "ann")
  await silent()
  assert.equal(seen.get("ask:" + gone.id)?.at, now)
  store.remove("message", gone.id)
  assert.equal(seen.get("ask:" + gone.id), null)

  // A flush must also catch a settlement missed while the listener was offline.
  const offline = ask("offline", "ann")
  await silent()
  assert.equal(seen.get("ask:" + offline.id)?.at, now)
  push.stop()
  store.remove("message", offline.id)
  await push.start(false, () => now)
  await silent()
  assert.equal(seen.get("ask:" + offline.id), null)

  now = day + 166 * hour // 22:00 UTC
  ask("member", "ann")
  await silent()
  const memberAt = now
  auth.db.run("UPDATE push_devices SET session = 'expired' WHERE user = 'ann'")
  await silent(now + 120_000)
  assert.equal(seen.get("ask:member")?.at, memberAt)
  auth.db.run("UPDATE push_devices SET session = ? WHERE user = 'ann'", [member.hash])
  await silent(day + 175 * hour - 1)
  const question = await alert(member, day + 175 * hour)
  assert.deepEqual(question.keys, ["ask:member"])
  assert.equal(await tap(owner, question, question.actions![0]!.action), false)
  store.save("project", { ...project, fresh: [{ id: "reset", at: now }] })
  assert.equal(await tap(member, question, question.actions![0]!.action), false)
  assert.deepEqual(replies(), [])
  await close(member, question.tag)

  // Existing replies can still contain the approval at index zero.
  for (const [id, text, approval] of [
    ["clear", "May I permanently clear all records from the database?", "Yes"],
    ["format", "May I format the hard drive?", "Proceed"],
    ["empty", "May I empty the production database?", "Yes"],
    ["accounts", "May I permanently clear all customer accounts?", "Yes"],
    ["messages", "May I permanently clear all chat messages?", "Yes"],
    ["discard", "May I discard all uncommitted changes?", "Yes"],
    ["trash", "May I permanently empty the trash?", "Yes"],
    ["downloads", "May I permanently empty the downloads directory?", "Yes"],
    ["backups", "May I permanently shred all the backups?", "Yes"],
    ["inbox", "May I permanently clear the entire inbox?", "Yes"],
    ["old-db", "May I permanently get rid of the old database?", "Yes"],
    ["apagar", "Posso apagar o banco de dados antigo?", "Sim"],
    ["reset", "May I factory reset your phone?", "Proceed"],
  ] as const) {
    now += 24 * hour // Keep each case independent of the daily close limit.
    const refusal = approval === "Sim" ? "Não" : "No"
    ask(id, undefined, text, [approval, refusal])
    await silent()
    const notification = await alert(owner, now + 120_000)
    assert.deepEqual(notification.keys, ["ask:" + id])
    assert.deepEqual(notification.actions, [{ action: "1", title: refusal }])
    assert.equal(await tap(owner, notification, "0"), false)
    assert.deepEqual(replies(), [])
    store.remove("message", id)
    await close(owner, notification.tag)
  }

  now += 1
  const risky = ask("delete", undefined, "May I delete the old database?", ["Yes, delete it", "No"])
  await silent()
  const deletion = await alert(owner, now + 120_000)
  assert.deepEqual(deletion.keys, ["ask:delete"])
  assert.deepEqual(deletion.actions, [{ action: "1", title: "No" }])
  assert.equal(await tap(owner, deletion, "0"), false)
  store.save("message", { ...risky, answers: ["Yes", "No"] })
  assert.equal(await tap(owner, deletion, "0"), false, "Generic approval must also be rejected")
  const no = deletion.actions![0]!.action
  assert.equal(await tap(member, deletion, no), false)
  assert.deepEqual(replies(), [])
  assert.equal(await tap(owner, deletion, no), true)
  assert.equal(await tap(owner, deletion, no), false)
  assert.deepEqual(replies(), [[project.id, "owner", "No"]])
  await close(owner, deletion.tag)

  now += 24 * hour
  ask("color", "ann", "Which color for the Delete button?", ["Blue", "Green"])
  await silent()
  const color = await alert(member, now + 120_000)
  assert.deepEqual(color.actions, [{ action: "0", title: "Blue" }, { action: "1", title: "Green" }])
  assert.equal(await tap(member, color, "0"), true)
  assert.deepEqual(replies(), [[project.id, "owner", "No"], [project.id, "ann", "Blue"]])
  await close(member, color.tag)
  push.stop()
  console.log("Only the intended person receives the question. Only the current safe button writes one reply.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
