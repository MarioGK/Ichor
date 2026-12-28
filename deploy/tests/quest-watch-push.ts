/** No external store or delivery service. Exercise real sessions, preferences and saved queues. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { AlertPayload } from "../../src/push.ts"
import type { Happened, Quest } from "../../src/types.ts"
import type { send } from "../../src/webpush.ts"

const home = mkdtempSync("/tmp/ichor-watch-push-")
process.env.ICHOR_HOME = home
process.env.ICHOR_OWNER = "owner@example.com"
process.env.ICHOR_ORIGIN = "https://ichor.example.test"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

const realNow = Date.now
try {
  const { live, sha } = await import("../../src/auth.ts")
  const { get, save, saveDeadline, savePeople } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { ORDERS } = await import("../../src/rights.ts")
  const { allow } = await import("../../src/allow.ts")
  const push = await import("../../src/push.ts")
  const project = "garden"
  const id = "gate"
  let now = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000 + 12 * 3_600_000
  Date.now = () => now
  save("project", {
    id: project, name: "Garden", url: "https://example.invalid/garden.git", branch: "main",
    rule: "any", servers: [], push: "ask", members: ["ann"],
    models: { god: "a/m", leader: "a/m", party: "a/m", judge: "a/m", helper: "a/m" },
  })
  const initial: Quest = { id, n: 1, project, by: "owner", title: "Garden gate", goal: "Paint it",
    state: "working", round: 1, at: Date.now() - 60_000, events: [{ what: "planned", at: Date.now() - 1 }] }
  save("quest", initial)
  const start = () => push.start(false, () => now)
  await start()
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
  const p256dh = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url")
  const endpoint = (name: string) => "https://fcm.googleapis.com/fcm/send/" + name
  function account(user: string, owner: boolean) {
    const email = user + "@example.com", hash = sha(user)
    save("user", { id: user, email, name: user, role: owner ? "owner" : "guest", at: now })
    privateTable("sessions").set(hash, { hash, user, email, via: "ts", until: now + 7 * 86_400_000 })
    return live(hash)!
  }
  const ann = account("ann", false), owner = account("owner", true)
  const connect = (name: string) => push.subscribe(name === "owner" ? owner : ann, {
    endpoint: endpoint(name), p256dh, auth: Buffer.alloc(16, 1).toString("base64url"), tz: "UTC", v: 2,
    prefs: { live: true, needs: false, quiet: false },
  }, now)
  for (const device of ["phone", "tablet", "owner"]) await connect(device)
  const pending = () => privateTable<{ kind: string; payload: string; tries: number; due: number }>("push_queue")
    .entries().filter(([, row]) => row.kind === "watch")
  async function flush(count: number, status = 201) {
    const hits: { device: string; payload: AlertPayload }[] = []
    const record: typeof send = async (sub, body) => {
      assert(!String(body).includes("PRIVATE"))
      hits.push({ device: sub.endpoint.split("/").at(-1)!, payload: JSON.parse(String(body)) })
      return status
    }
    await push.flushOnce(now, record)
    assert.equal(hits.length, count, JSON.stringify(hits))
    return hits
  }
  function append(what: Happened["what"], patch: Partial<Quest> = {}) {
    const q = get("quest", id)!
    return save("quest", { ...q, ...patch, events: [...(q.events ?? []), { what, at: now, why: "PRIVATE" }] })
  }
  assert.notEqual(initial.by, ann.id)
  assert.ok(Object.hasOwn(ORDERS, "quest.watch"), "Members need a watch action for another person's quest")
  allow(ann, "quest.watch", { id, watching: true })
  const { saveWatch, watchView } = await import("../../src/quest-watch.ts")
  saveWatch(ann, id, { watching: true })
  now++
  append("asks")
  append("begun")
  await flush(0)
  const tags = new Set<string>()
  for (const what of ["go", "judge", "back", "judge", "passed", "pushing", "stuck", "paused", "resumed"] as const) {
    const q = append(what)
    save("quest", { ...q })
    const rows = pending()
    assert.equal(rows.length, 2)
    const payload = rows[0]![1].payload
    assert(!/PRIVATE|Garden gate/.test(payload))
    const event = JSON.parse(payload)
    assert.equal(event.what, what)
    assert.equal(event.at, now)
    const hits = await flush(2)
    assert.deepEqual(hits.map(h => h.device).sort(), ["phone", "tablet"])
    const tag = hits[0]!.payload.tag
    assert(!tags.has(tag))
    tags.add(tag)
    assert(hits.every(h => h.payload.url === "/garden/1" && h.payload.tag === tag))
    console.log(id, now, what, event.occurrence, tag, "recipients", hits.length)
    // Simulate interruption between recording a receipt and removing the queue row.
    for (const [key, row] of rows) privateTable("push_queue").set(key, row)
    push.stop()
    await start()
    await connect("phone")
    save("quest", { ...q })
    await flush(0)
  }
  push.look(ann, endpoint("phone"), true)
  push.setPrefs(ann, endpoint("tablet"), { live: false })
  append("planned")
  await flush(0)
  push.look(ann, endpoint("phone"), false)
  await connect("tablet")
  await flush(0)

  now++
  const stopped = append("stopped")
  await flush(2, 503)
  push.stop()
  await start()
  now += 29_999
  save("quest", { ...stopped, title: "Updated gate" })
  await flush(0)
  now++
  const retries = await flush(2)
  assert(retries.every(h => h.payload.title.includes("Updated gate")))
  console.log(id, stopped.events!.at(-1)!.at, "stopped", retries[0]!.payload.tag, "retry recipients", retries.length)
  await flush(0)

  for (const path of ["unwatch", "revoke"]) {
    saveWatch(ann, id, { watching: true })
    push.setPrefs(ann, endpoint("tablet"), { quiet: true, from: "11:00", to: "14:00" })
    now++
    append("judge")
    assert.equal((await flush(1, 503))[0]!.device, "phone")
    assert.deepEqual(pending().map(([, row]) => row.tries).sort(), [0, 1])
    assert(pending().every(([, row]) => row.due > now))
    if (path === "unwatch") saveWatch(ann, id, { watching: false })
    else savePeople(project, [], [])
    assert.equal(watchView(ann.id, id).watching, false)
    now++
    append("back")
    push.stop()
    await start()
    await flush(0)
    assert.equal(pending().length, 0)
    if (path === "revoke") savePeople(project, ["ann"], [])
    now += 86_400_000
    append("passed")
    await flush(0)
    console.log(path, "quiet and retry queues cleared, later sends 0")
  }
  await connect("tablet")
  saveWatch(owner, id, { watching: true })
  saveWatch(ann, id, { watching: true })
  now++
  append("delivered", { state: "delivered", ended: now })
  const delivered = await flush(3)
  assert.deepEqual(delivered.map(h => h.device).sort(), ["owner", "phone", "tablet"])
  assert.equal(delivered.filter(h => h.payload.tag.startsWith("watch-")).length, 2)
  console.log(id, now, "delivered recipients", delivered.length, "including one ordinary owner delivery")
  await flush(0)

  // Five completed releases establish a ten-minute forecast. Waiting for Q12 adds eight minutes.
  push.stop()
  const m = 60_000
  now = Math.ceil(now / m) * m
  save("project", { ...get("project", project)!, id: "harbor", name: "Harbor", live: "https://example.invalid" })
  const q: Quest = { id: "release", project: "harbor", n: 10, title: "Release", goal: "", round: 1,
    state: "going", at: now - 30 * m, pushed: now, events: [{ at: now - 30 * m, what: "posted" }] }
  for (let n = 1; n <= 5; n++) {
    const ended = now - n * 120 * m, at = ended - 11 * m
    save("quest", { ...q, id: "history-" + n, n, at, pushed: at + m, ended, state: "delivered",
      events: [{ at, what: "posted" }, { at: ended, what: "delivered" }] })
  }
  save("quest", q)
  save("quest", { ...q, id: "short", n: 11, pushed: now - 7 * m })
  save("quest", { ...q, id: "long", n: 12, pushed: now - 2 * m })
  const deadlineAt = now + 15 * m
  const late = { ...q, behind: [11, 12] }
  saveWatch(owner, q.id, { deadlineAt })
  await start()
  await flush(0)
  const warnings = new Set<string>()
  for (const episode of [1, 2]) {
    save("quest", late)
    save("quest", { ...late })
    const ref = JSON.parse(pending()[0]![1].payload)
    assert.equal(ref.episode, episode)
    const [hit] = await flush(1)
    assert.equal(hit!.device, "owner")
    assert.equal(hit!.payload.url, "/harbor/10")
    assert.match(hit!.payload.body, /3 min past your deadline.*Q12\b/)
    warnings.add(hit!.payload.tag)
    console.log(q.id, "episode", episode, hit!.payload.tag, hit!.payload.body, "recipients 1")
    push.stop()
    await start()
    save("quest", late)
    await flush(0)
    save("quest", q)
    await flush(0)
  }
  assert.equal(warnings.size, 2)
  save("quest", late)
  await flush(1, 503)
  save("quest", q)
  await flush(0)
  assert.equal(pending().length, 0)
  save("quest", late)
  assert.equal(pending().length, 1)
  saveWatch(owner, q.id, { deadlineAt: now + 60 * m })
  now += 30_000
  await flush(0)
  assert.equal(pending().length, 0)
  console.log("Recovery and deadline replacement suppressed stale warnings, later sends 0")
  // The revision-protected editor supersedes the old target without opting into milestones.
  saveDeadline(q.id, 0, { at: deadlineAt, zone: "UTC" })
  assert.deepEqual(watchView(owner.id, q.id), { watching: false, deadlineAt })
  assert.throws(() => saveWatch(owner, q.id, { deadlineAt: null }))
  assert.equal(pending().length, 1)
  saveDeadline(q.id, 1, null)
  assert.deepEqual(watchView(owner.id, q.id), { watching: false, deadlineAt: null })
  await flush(0)
  assert.equal(pending().length, 0)
  saveDeadline(q.id, 2, { at: deadlineAt, zone: "UTC" })
  push.stop()
  await start()
  const [savedWarning] = await flush(1)
  assert.equal(savedWarning!.device, "owner")
  assert.match(savedWarning!.payload.body, /past your deadline.*Q12\b/)
  await flush(0)
  push.stop()
} finally {
  Date.now = realNow
  rmSync(home, { recursive: true, force: true })
}
