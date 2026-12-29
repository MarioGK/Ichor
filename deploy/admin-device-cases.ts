import assert from "node:assert/strict"
import { deviceRevision, pushField, type DeviceField, type DeviceRequest, type DeviceValue } from "../src/admin-device-protocol.ts"
import { defaultPushPrefs, type PushPrefs } from "../src/device-preferences.ts"
import type { AdminCase, AdminFixture, DeviceObserver } from "./admin-fixture.ts"

const changes: Record<DeviceField, [string, DeviceValue]> = {
  enter: ["setting.ichor.you.enter", "line"], read: ["setting.ichor.look.read", "largest"],
  strength: ["setting.ichor.look.strength", "calm"], sound: ["setting.ichor.look.sound", false],
  volume: ["setting.ichor.look.volume", 0], anyway: ["control.effects.anyway", true],
  speed: ["control.voice.speed", 1.5],
  needs: ["setting.ichor.notifications.needs", false], live: ["setting.ichor.notifications.live", true],
  called: ["setting.ichor.notifications.called", false], quiet: ["setting.ichor.notifications.quiet", false],
  from: ["setting.ichor.notifications.from", "23:10"], to: ["setting.ichor.notifications.to", "06:30"],
}

function provide(key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { configurable: true, value })
}

export async function isolatedPush(f: Pick<AdminFixture, "store">, actor: AdminFixture["owner"], enabled: boolean,
  onWrite: (patch: Partial<PushPrefs>) => void) {
  const { privateTable } = await import("../src/private-store.ts")
  const { sha } = await import("../src/auth.ts")
  const { route } = await import("../src/push.ts")
  const { getPushState, existingPush } = await import("../src/web/notify.tsx")
  const endpoint = "https://example.invalid/isolated"
  const devices = privateTable<{ id: string; user: string; session: string; endpoint: string; prefs: string; tz: string }>("push_devices")
  const prefs = defaultPushPrefs(actor.owner)
  devices.set(sha(endpoint), { id: sha(endpoint), user: actor.id, session: actor.session, endpoint,
    prefs: JSON.stringify({ ...prefs, v: 3 }), tz: "UTC" })
  const saved = () => JSON.parse(devices.get(sha(endpoint))!.prefs) as PushPrefs
  if (enabled) {
    const notification = { permission: "granted", requestPermission: () => assert.fail("No permission prompt") }
    provide("window", { Notification: notification, PushManager: {} })
    provide("Notification", notification)
    provide("navigator", { serviceWorker: { getRegistration: async () => ({
      pushManager: { getSubscription: async () => ({ endpoint }) },
    }) } })
    Object.assign(getPushState(), { on: true, endpoint, prefs, savedPrefs: prefs })
    provide("fetch", async (path: string, init: RequestInit) => {
      assert.ok(path === "/push/status" || path === "/push/prefs")
      const token = actor.id + f.store.home
      const headers = new Headers(init.headers)
      headers.set("cookie", "ichor=" + token + "; __Host-ichor=" + token)
      if (path === "/push/prefs") onWrite(JSON.parse(String(init.body)).prefs)
      return route(new Request("https://example.invalid" + path, { ...init, headers }), path.slice(6), true, false)
    })
  }
  const edit = (patch: Partial<PushPrefs>, session = actor.session) => {
    const row = devices.get(sha(endpoint))!
    devices.set(row.id, { ...row, session, prefs: JSON.stringify({ ...saved(), ...patch }) })
  }
  async function reload() {
    // Discard the page's values. Only the subscription identity survives.
    const fresh = defaultPushPrefs(actor.owner)
    Object.assign(getPushState(), { on: true, endpoint, prefs: fresh, savedPrefs: fresh })
    const read = await existingPush(actor.id, () => true)
    assert.ok(read)
    assert.deepEqual(getPushState().savedPrefs, read)
    return read
  }
  return { endpoint, prefs, saved, edit, reload, getPushState }
}

// The test runner gives each case a new process. Only browser APIs and the
// socket boundary are simulated. The preference routes use the isolated store.
async function run(f: AdminFixture, field: DeviceField, observe?: DeviceObserver) {
  const [id, value] = changes[field]
  const { deviceWriters, handleDeviceReply } = await import("../src/admin/device.ts")
  const { openAdminSocket, closeAdminSocket } = await import("../src/admin/origin.ts")
  const { bindAdminPage, resolveAdmin } = await import("../src/admin/binding.ts")
  const { executeAdmin, undoAdmin } = await import("../src/admin/execute.ts")
  const { useLiveStore } = await import("../src/web/live.ts")
  const { handleAdminDevice } = await import("../src/web/admin-device.ts")
  const { getPushState } = await import("../src/web/notify.tsx")
  const writer = deviceWriters.find(w => w.ids.includes(id))!
  assert.ok(writer)
  const actor = field === "called" ? f.member : f.owner
  const socket = actor.owner ? f.socket : {}
  if (!actor.owner) openAdminSocket(socket, actor)
  const page = actor.owner ? f.human : bindAdminPage(socket, actor, f.sharedProject.id, () => true)
  const current = () => resolveAdmin(page)
  const c = current(), x = { id, value }
  const snap = { ...useLiveStore.getState().snap, state: "open" as const, me: f.read("user", actor.id) }
  useLiveStore.setState({ ...snap, snap })
  const data = new Map([["effects", JSON.stringify({ strength: "strong", anyway: false, sound: true, volume: 63, offered: true })],
    ["ichor.voice.speed", "1"], ["device", JSON.stringify({ read: "large", enter: "send" })]])
  let writes = 0
  provide("localStorage", { getItem: (k: string) => data.get(k) ?? null,
    setItem(k: string, v: string) {
      if (k === "effects-met-since") return // Module startup, independent of preferences.
      data.set(k, v)
      writes++
    } })
  provide("matchMedia", () => ({ matches: true }))
  const { endpoint, prefs, saved } = await isolatedPush(f, actor, pushField(field), () => writes++)
  const key = field === "speed" ? "ichor.voice.speed" : field === "read" || field === "enter" ? "device" : "effects"
  const stored = () => pushField(field) ? saved()[field] :
    field === "speed" ? Number(data.get(key)) : JSON.parse(data.get(key)!)[field]
  const records: import("../src/admin/journal.ts").AdminRecord[] = []
  observe?.(stored, records)
  const original = stored()
  const requests: DeviceRequest[] = []
  let failure: unknown
  Object.assign(socket, { send(raw: string) {
    assert.ok(!raw.includes(actor.session) && !raw.includes(endpoint) && !raw.includes(f.canary))
    const request = JSON.parse(raw).adminDevice as DeviceRequest
    requests.push(request)
    void (async () => {
      const reply = await handleAdminDevice(request)
      assert.ok(reply)
      assert.equal(await handleAdminDevice(request), undefined)
      assert.equal(handleDeviceReply({}, reply), false)
      assert.equal(handleDeviceReply(socket, { ...reply, field: "unknown" }), false)
      assert.equal(handleDeviceReply(socket, { ...reply, operation: crypto.randomUUID() }), false)
      assert.equal(handleDeviceReply(socket, { ...reply, expires: 0 }), false)
      assert.equal(handleDeviceReply(socket, { ...reply, snapshot: {} }), false)
      if (field === "speed" && reply.kind === "ack" && writes === 1) return // drop the actual save receipt
      assert.equal(handleDeviceReply(socket, reply), true)
      assert.equal(handleDeviceReply(socket, reply), false)
    })().catch(e => { failure = e })
    return 1
  } })
  const initial = new Map(data)
  const initialPush = saved()
  const before = await writer.read(c, x)
  assert.equal(before.value, original)
  assert.notEqual(original, value)
  assert.equal(writes, 0)
  assert.deepEqual(data, initial)
  assert.deepEqual(saved(), initialPush)
  const receipt = await executeAdmin(page, { requestId: crypto.randomUUID(), changes: [x] })
  if (failure) throw failure
  assert.equal(receipt.status, "verified", id + " " + receipt.reason)
  assert.equal(receipt.items[0]?.status, "verified")
  assert.ok(receipt.operationId)
  const { getAdmin, listAdmin } = await import("../src/admin/journal.ts")
  const recorded = getAdmin(current(), receipt.operationId)
  assert.equal(recorded?.items[0]?.id, id)
  assert.equal(recorded?.items[0]?.phase, "verified")
  const after = await writer.read(c, x)
  if (failure) throw failure
  assert.equal(writer.verify(before, after, x), true)
  assert.equal(writes, 1)
  assert.equal(requests.filter(r => r.kind === "apply").length, 1)
  assert.equal(new Set(requests.map(r => r.challenge)).size, requests.length)
  assert.equal(requests.at(-1)?.kind, "read")
  if (pushField(field)) {
    assert.deepEqual(saved(), { ...prefs, v: 3, [field]: value })
    assert.equal(getPushState().prefs[field], value)
    assert.equal(getPushState().savedPrefs[field], value)
  }
  function checkStorage(expected: unknown) {
    assert.equal(stored(), expected)
    for (const [name, raw] of initial) {
      if (pushField(field) || name !== key) assert.equal(data.get(name), raw)
      else if (field === "speed") assert.equal(data.get(key), String(expected))
      else assert.deepEqual(JSON.parse(data.get(key)!), { ...JSON.parse(raw), [field]: expected })
    }
    assert.deepEqual(saved(), pushField(field) ? { ...initialPush, [field]: expected } : initialPush)
  }
  checkStorage(value)
  if (field === "sound") {
    const request = { kind: "read", field: "volume", operation: crypto.randomUUID(), challenge: crypto.randomUUID(),
      expectedRevision: null, expires: Date.now() + 10000 }
    assert.deepEqual(await handleAdminDevice(request), { ...request, kind: "unavailable", value: null })
    assert.equal(await handleAdminDevice({ ...request, expires: 0 }), undefined)
    assert.equal(await handleAdminDevice({ ...request, kind: "apply", expectedRevision: deviceRevision("volume", 63), value: null }), undefined)
  }

  assert.equal(receipt.undo, true)
  const reversal = await undoAdmin(page, receipt.operationId)
  if (failure) throw failure
  assert.equal(reversal.status, "verified", id + " " + reversal.reason)
  assert.ok(reversal.operationId)
  assert.equal(getAdmin(current(), reversal.operationId)?.undoOf, receipt.operationId)
  assert.equal(getAdmin(current(), receipt.operationId)?.items[0]?.reversedBy, reversal.operationId)
  assert.equal(writes, 2)
  checkStorage(original)
  records.push(...listAdmin(current()))
  if (field === "enter") {
    await writer.read(c, x)
    const changed = () => ({ ...current(), me: f.member })
    await assert.rejects(writer.apply(c, x, { operation: crypto.randomUUID(), recheck: changed }))
    assert.equal(writes, 2)
  }
  if (field === "read") {
    data.set("device", JSON.stringify({ read: "usual", enter: "line" }))
    const undo = { id, value: before.value }
    await assert.rejects(writer.apply(c, undo, { operation: crypto.randomUUID(), recheck: current }))
    assert.equal(writes, 2)
    assert.deepEqual(JSON.parse(data.get("device")!), { read: "usual", enter: "line" })
  }
  if (field === "enter") await browserStorage(f.store.home)
  closeAdminSocket(socket)
  await assert.rejects(writer.read(c, x))
  if (failure) throw failure
}

export const deviceCases: AdminCase[] = (Object.keys(changes) as DeviceField[]).map(field => ({
  id: changes[field][0], run: (f, observe) => run(f, field, observe),
}))

export async function browserStorage(home: string) {
  const { findChromium, startBrowser } = await import("./page.ts")
  const chromeBin = findChromium()
  if (!chromeBin) {
    console.log("Chromium unavailable. Real browser storage remains unverified.")
    return
  }
  const build = await Bun.build({ entrypoints: [import.meta.dir + "/admin-device-browser.ts"],
    target: "browser", format: "esm", splitting: false, define: { "process.env.NODE_ENV": '"production"' } })
  assert.ok(build.success, build.logs.join("\n"))
  const entry = build.outputs.find(o => o.kind === "entry-point" && o.path.endsWith(".js"))
  assert.ok(entry, "Missing device browser entry point")
  const source = await entry.text()
  const file = home + "/device.html"
  await Bun.write(file, '<!doctype html><body id="device-test"></body>')
  const browser = await startBrowser({ chromeBin })
  try {
    const page = await browser.newPage({ isolated: true })
    async function initialize(page: import("./page.ts").BrowserPage) {
      // Page.reload returns before navigation commits. Never reuse the old handler.
      await page.waitFor("document.body?.id === 'device-test' && !window.handleAdminDevice", "fresh device document")
      // Await module evaluation so Chromium reports the actual startup exception.
      await page.eval(`(async () => {
        window.WebSocket = undefined
        const url = URL.createObjectURL(new Blob([${JSON.stringify(source)}], { type: "text/javascript" }))
        try { await import(url) } finally { URL.revokeObjectURL(url) }
      })()`)
      assert.equal(await page.eval("typeof window.handleAdminDevice"), "function")
    }
    await page.goto(new URL("file://" + file).href)
    await initialize(page)
    const other = await browser.newPage({ isolated: true })
    await other.goto(new URL("file://" + file).href)
    await initialize(other)
    const request = { kind: "apply", field: "enter", operation: crypto.randomUUID(), challenge: crypto.randomUUID(),
      expectedRevision: deviceRevision("enter", "send"), value: "line", expires: Date.now() + 12000 }
    const reply = await page.eval("handleAdminDevice(" + JSON.stringify(request) + ")")
    assert.equal(reply.kind, "ack")
    assert.equal(await page.eval("device().enter"), "line")
    assert.equal(await other.eval("device().enter"), "send")
    assert.equal(await other.eval('localStorage.getItem("device")'), null)
    const apply = (overrides: object = {}, guard = "true", actor = "isolated") => {
      const next = { ...request, challenge: crypto.randomUUID(), ...overrides }
      return other.eval("handleAdminDevice(" + JSON.stringify(next) + ", () => " + guard + ", " + JSON.stringify(actor) + ")")
    }
    assert.equal((await apply({}, "true", "other-account")).kind, "unavailable")
    assert.equal(await apply({}, "false"), undefined)
    await other.setOffline(true)
    await other.waitFor("navigator.onLine === false", "offline device")
    assert.equal(await apply(), undefined)
    await other.setOffline(false)
    await other.waitFor("navigator.onLine", "reconnected device")
    assert.equal((await apply({ expectedRevision: reply.revision })).kind, "unavailable")
    await other.eval('Storage.prototype.setItem = () => { throw new DOMException("Blocked") }; true')
    assert.equal((await apply()).kind, "unavailable")
    assert.equal((await apply({ field: "sound", expectedRevision: deviceRevision("sound", false), value: true })).kind, "unavailable")
    assert.equal(await other.eval("prefs().sound"), false)
    assert.equal(await other.eval("device().enter"), "send")
    assert.equal(await other.eval('localStorage.getItem("device")'), null)
    await page.reload()
    await initialize(page)
    assert.equal(await page.eval('JSON.parse(localStorage.getItem("device")).enter'), "line")
    const read = { kind: "read", field: "enter", operation: request.operation, challenge: crypto.randomUUID(),
      expectedRevision: reply.revision, expires: Date.now() + 12000 }
    assert.equal((await page.eval("handleAdminDevice(" + JSON.stringify(read) + ")")).value, "line")
    console.log("Chromium reread the saved Enter preference after reload.")
  } finally { await browser.close() }
}
