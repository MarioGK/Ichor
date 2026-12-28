import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
const { deviceRequest, quietPair, quietRequest, quietRevision, quietRevisionMatches, repeatedKeys } =
  await import("../../src/admin-device-protocol.ts")

const home = mkdtempSync("/tmp/ichor-quiet-")
const origin = "https://ichor.example.test"
process.env.ICHOR_HOME = home
process.env.ICHOR_OWNER = "owner@example.com"
process.env.ICHOR_ORIGIN = origin
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { sha, live } = await import("../../src/auth.ts")
  const { privateTable, privateRevision } = await import("../../src/private-store.ts")
  const push = await import("../../src/push.ts")
  const { handleAdminDevice } = await import("../../src/web/admin-device.ts")
  const { getPushState } = await import("../../src/web/notify.tsx")
  const { useLiveStore } = await import("../../src/web/live.ts")
  const actor = { id: "ann", email: "owner@example.com", role: "owner" as const, name: "Ann", at: Date.now() }
  const session = sha("original")
  const sessions = privateTable("sessions")
  for (const hash of [session, sha("other")])
    sessions.set(hash, { hash, user: actor.id, email: actor.email, via: "ts", until: Date.now() + 60_000 })
  const me = live(session)!
  assert.ok(me.owner)
  const endpoint = "https://fcm.googleapis.com/fcm/send/local"
  const id = sha(endpoint)
  const devices = privateTable("push_devices")
  const initial = push.defaultPrefs(true)
  const row = { id, endpoint, user: actor.id, session, prefs: JSON.stringify({ v: 3, ...initial }),
    tz: "Europe/London", at: Date.now(), v: 2, p256dh: "local", auth: "local" }
  devices.set(id, row)
  const version = () => privateRevision("push_devices", id)
  const snap = useLiveStore.getState().snap
  useLiveStore.setState({ snap: { ...snap, state: "open", me: actor, hellos: 1 } })
  Object.assign(getPushState(), { on: true, endpoint, prefs: initial, savedPrefs: initial })
  const permission = { permission: "granted", requestPermission: () => assert.fail("permission prompt") }
  let local = endpoint
  const reg = { pushManager: { getSubscription: async () => ({ endpoint: local }) } }
  Object.assign(globalThis, { window: { PushManager: {}, Notification: permission }, Notification: permission })
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    onLine: true, serviceWorker: { getRegistration: async () => reg },
  } })
  const post = (action: string, body: object, token = "original") => push.route(new Request(origin + "/push/" + action, {
    method: "POST", headers: { cookie: "__Host-ichor=" + token }, body: JSON.stringify(body),
  }), action, true, false)
  const status = async () => (await (await post("status", { endpoint, user: actor.id, readOnly: true })).json()) as
    { prefs: typeof initial; revision: string }
  let writes = 0, reads = 0, interrupt = false, lost = false
  let corrupt: "from" | "to" | undefined
  let race: (() => void) | undefined
  let savedBody: Record<string, unknown> = {}
  Object.assign(globalThis, { fetch: async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (path === "/push/status") {
      reads++
      if (interrupt) throw Error("interrupted")
      const response = await post("status", body)
      if (corrupt) {
        const data = await response.json() as { prefs: typeof initial }
        data.prefs[corrupt] = "10:00"
        return Response.json(data)
      }
      return response
    }
    assert.equal(path, "/push/prefs")
    writes++
    savedBody = body
    race?.()
    const response = await post("prefs", body)
    if (lost) throw Error("lost response")
    return response
  } })
  const frame = () => ({ field: "quietHours", operation: crypto.randomUUID(), challenge: crypto.randomUUID(),
    expires: Date.now() + 12_000, kind: "read", expectedRevision: null })
  const target = { from: "23:10", to: "06:30" }
  const handle = (input: unknown, active = () => true, user = actor.id) => handleAdminDevice(input, active, user)
  async function prepare(active = () => true) {
    const request = frame()
    const reply = await handle(request, active)
    assert.ok(reply?.kind === "readback" && reply.field === "quietHours", "Expected both quiet-hour times from the originating device")
    assert.ok(quietRevisionMatches(reply.revision, reply.value))
    assert.ok(!JSON.stringify(reply).includes(endpoint) && !JSON.stringify(reply).includes("needs"))
    assert.equal(await handle(request), undefined)
    return { ...request, kind: "apply", challenge: crypto.randomUUID(), expectedRevision: reply.revision, value: target }
  }

  const apply = await prepare()
  const original = version()
  assert.ok(quietRequest(apply) && !deviceRequest(apply))
  assert.equal(quietRevision({ ...target }, "a".repeat(64)), quietRevision({ to: target.to, from: target.from }, "a".repeat(64)))
  const expected = { field: apply.field, revision: apply.expectedRevision, user: actor.id, expires: apply.expires }
  for (const value of [{ ...target, from: "24:00" }, { ...target, to: "06:60" }, { from: target.from },
    { ...target, quiet: true }, [target, target], null]) {
    assert.ok(!quietPair(value))
    assert.equal(await handle({ ...apply, value }), undefined)
    if (value && !Array.isArray(value)) assert.equal((await post("prefs", { endpoint, prefs: value, expected })).status, 409)
  }
  for (const extra of [{ expires: Date.now() }, { other: true }, { expectedRevision: "forged" }])
    assert.equal(await handle({ ...apply, ...extra }), undefined)
  const body = { endpoint, prefs: target, expected }
  const duplicate = JSON.stringify(body).replace('"from":', '"from":"10:00","from":')
  assert.ok(repeatedKeys(duplicate, JSON.parse(duplicate)))
  await assert.rejects(push.route(new Request(origin + "/push/prefs", {
    method: "POST", headers: { cookie: "__Host-ichor=original" }, body: duplicate,
  }), "prefs", true, false), /only once/)
  assert.equal((await post("prefs", body, "other")).status, 409)
  const originalSession = sessions.get(session)!
  const pending = post("prefs", body)
  sessions.del(session)
  assert.equal((await pending).status, 409)
  sessions.set(session, originalSession)
  assert.equal((await post("prefs", { ...body, tz: "UTC" })).status, 409)
  assert.equal((await post("prefs", { ...body, expected: { ...expected, expires: 0 } })).status, 409)
  assert.equal(version(), original)
  assert.equal(writes, 0)
  const ack = await handle(apply)
  assert.ok(ack?.kind === "ack" && ack.field === "quietHours")
  assert.deepEqual(ack.value, target)
  assert.equal(writes, 1)
  assert.equal(reads, 3)
  assert.deepEqual(savedBody, body)
  const fresh = await status()
  assert.deepEqual(fresh.prefs, { ...initial, ...target })
  assert.equal(ack.revision, quietRevision(target, fresh.revision))
  assert.equal(devices.get(id)?.tz, row.tz)
  assert.equal(await handle(apply), undefined)
  assert.equal((await post("prefs", savedBody)).status, 409)
  console.log("One guarded save, independent status and fresh read agree on 23:10 and 06:30. Invalid and replayed saves refused.")

  let connected = true
  const old = await prepare(() => connected)
  connected = false
  assert.equal((await handle(old))?.kind, "unavailable")
  assert.equal((await handle(frame(), undefined, "foreign"))?.kind, "unavailable")
  local += "-other"
  assert.equal((await handle(frame()))?.kind, "unavailable")
  local = endpoint
  permission.permission = "denied"
  assert.equal((await handle(frame()))?.kind, "unavailable")
  permission.permission = "granted"
  interrupt = true
  assert.equal((await handle(frame()))?.kind, "unavailable")
  interrupt = false
  const stale = await prepare()
  push.setPrefs(me, endpoint, { needs: false })
  push.setPrefs(me, endpoint, { needs: true })
  assert.equal((await handle(stale))?.kind, "unavailable")
  const replaced = await prepare()
  devices.set(id, { ...devices.get(id)!, auth: "replacement" })
  assert.equal((await handle(replaced))?.kind, "unavailable")
  push.setPrefs(me, endpoint, { quiet: false })
  assert.equal((await handle(frame()))?.kind, "unavailable")
  const disabled = await status()
  assert.equal((await post("prefs", { ...body, expected: { ...expected,
    revision: quietRevision(disabled.prefs, disabled.revision) } })).status, 409)
  assert.equal(writes, 1)
  push.setPrefs(me, endpoint, { quiet: true, from: "20:00" })
  race = () => { push.setPrefs(me, endpoint, { to: "05:00" }) }
  assert.equal((await handle(await prepare()))?.kind, "unavailable")
  assert.deepEqual((await status()).prefs, { ...initial, from: "20:00", to: "05:00" })
  race = undefined
  lost = true
  const ambiguous = await prepare()
  assert.equal((await handle(ambiguous))?.kind, "unavailable")
  assert.equal(await handle(ambiguous), undefined)
  assert.equal(writes, 3)
  assert.deepEqual((await status()).prefs, { ...initial, ...target })
  lost = false
  for (const key of ["from", "to"] as const) {
    push.setPrefs(me, endpoint, { from: "20:00", to: "05:00" })
    const check = await prepare()
    race = () => { corrupt = key }
    assert.equal((await handle(check))?.kind, "unavailable")
    corrupt = undefined
    race = undefined
  }
  const scalar = { ...frame(), field: "from" }
  const single = await handle(scalar)
  assert.ok(single?.kind === "readback" && single.field === "from")
  const result = await handle({ ...scalar, kind: "apply", challenge: crypto.randomUUID(),
    value: "21:15", expectedRevision: single.revision })
  assert.equal(result?.kind, "ack")
  assert.deepEqual((await status()).prefs, { ...initial, ...target, from: "21:15" })
  console.log("Stale, interrupted, foreign and concurrent requests refused. Lost response never retried. Scalar save preserved the end.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
