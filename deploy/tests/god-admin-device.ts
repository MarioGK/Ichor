import assert from "node:assert/strict"
import { adminFixture } from "../admin-fixture.ts"
import type { DeviceRequest } from "../../src/admin-device-protocol.ts"

const f = await adminFixture()
const { openAdmin, deliverAdmin } = await import("../../src/admin/transport.ts")
const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
const { bindAdminPage, resolveAdmin } = await import("../../src/admin/binding.ts")
const { adminReceipt, executeAdmin, undoAdmin } = await import("../../src/admin/execute.ts")
const { getAdmin, listAdmin } = await import("../../src/admin/journal.ts")
const { deviceWriters, handleDeviceReply } = await import("../../src/admin/device.ts")
const { adminConnected, adminDisconnected, receiveAdmin } = await import("../../src/web/admin-socket.ts")
const { useLiveStore } = await import("../../src/web/live.ts")
const me = f.read("user", f.owner.id)
const snap = { ...useLiveStore.getState().snap, state: "open" as const, me }
useLiveStore.setState({ ...snap, snap })
const storage = new Map([["effects", JSON.stringify({ sound: true, offered: true, volume: 70 })]])
let denied = false, writes = 0
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem(key: string, value: string) {
    if (denied) throw Error("Storage unavailable")
    if (key === "effects-met-since") return // Module startup, independent of preferences.
    storage.set(key, value)
    writes++
  },
} })
const { device } = await import("../../src/web/device.ts")
const { prefs } = await import("../../src/web/effects/prefs.ts")
const other = {}
openAdminSocket(other, f.owner)
const second = bindAdminPage(other, f.owner, f.project.id, () => true)
const challenges: DeviceRequest[] = []
const actors: unknown[] = []
const events: string[] = []
const rejected: boolean[] = []
let stale = false
const page = Object.assign(f.socket, { send(raw: string) {
  const frame = JSON.parse(raw)
  if (frame.adminDevice) {
    const request: DeviceRequest = frame.adminDevice
    actors.push(frame.actorId)
    challenges.push(request)
    if (stale && request.kind === "apply") storage.set("device", JSON.stringify({ read: "large" }))
    receiveAdmin(browser, raw)
  } else events.push(raw)
  return 1
} })
const channel = openAdmin(page, f.owner, () => true)
const browser = { readyState: 1, send(raw: string) {
  const { admin } = JSON.parse(raw)
  assert.equal(admin.kind, "device")
  const { reply } = admin
  rejected.push(handleDeviceReply(other, reply))
  rejected.push(handleDeviceReply(page, { ...reply, operation: crypto.randomUUID() }))
  rejected.push(handleDeviceReply(page, { ...reply, revision: "fabricated" }))
  void channel.receive(admin, Buffer.byteLength(raw))
  rejected.push(handleDeviceReply(page, reply))
} } as unknown as WebSocket
adminConnected(browser)
try {
  const id = "setting.ichor.you.enter"
  const request = { requestId: crypto.randomUUID(), changes: [{ id, value: "line" }] }
  const c = f.context()
  const initial = new Map(storage)
  await deviceWriters.find(w => w.ids.includes(id))!.read(c, request.changes[0]!)
  assert.equal(f.inspect(c, id)?.current, "send", "God must see the originating page’s verified Enter preference")
  assert.equal(f.inspect(resolveAdmin(second), id)?.current, undefined)
  assert.equal(f.inspect(f.context(), id)?.current, undefined)
  assert.equal(writes, 0)
  assert.deepEqual(storage, initial)
  const result = await executeAdmin(f.binding, request)
  assert.equal(result.status, "verified", result.reason)
  assert.ok(result.operationId && result.undo)
  assert.equal(device().enter, "line")
  assert.equal(JSON.parse(storage.get("device")!).enter, "line")
  assert.equal(challenges.filter(x => x.kind === "apply").length, 1)
  assert.equal(challenges.at(-1)?.kind, "read")
  assert.equal((await executeAdmin(f.binding, request)).operationId, result.operationId)
  assert.equal(writes, 1)
  assert.ok(!deliverAdmin(f.binding, result).includes("line"))
  assert.equal(JSON.parse(events.at(-1)!).admin.result.items[0].after, "line")
  const record = getAdmin(f.context(), result.operationId)!
  assert.equal(record.source, "god")
  assert.equal(getAdmin(resolveAdmin(second), result.operationId), undefined)
  assert.deepEqual(listAdmin(resolveAdmin(second)), [])
  assert.throws(() => adminReceipt(resolveAdmin(second), record))
  assert.equal((await undoAdmin(second, result.operationId)).status, "blocked")
  assert.equal(writes, 1)
  assert.equal((await f.undo(result.operationId)).status, "verified")
  assert.equal(device().enter, "send")
  assert.equal(writes, 2)

  const volume = await f.execute({ id: "setting.ichor.look.volume", value: 0 })
  assert.equal(volume.items[0]?.after, 0)
  assert.equal(prefs().volume, 0)
  const sound = await f.execute({ id: "setting.ichor.look.sound", value: false })
  assert.equal(sound.items[0]?.after, false)
  assert.equal(prefs().sound, false)
  assert.equal(writes, 4)
  denied = true
  const refused = await executeAdmin(f.binding, { ...request, requestId: crypto.randomUUID() })
  assert.equal(refused.status, "uncertain")
  assert.equal(device().enter, "send")
  denied = false
  stale = true
  const conflict = await executeAdmin(f.binding, { requestId: crypto.randomUUID(),
    changes: [{ id: "setting.ichor.look.read", value: "largest" }] })
  assert.equal(conflict.status, "uncertain")
  assert.equal(JSON.parse(storage.get("device")!).read, "large")
  assert.equal(writes, 4)
  assert.deepEqual(listAdmin(resolveAdmin(second)), [])
  assert.equal(new Set(challenges.map(x => x.challenge)).size, challenges.length)
  assert.equal(rejected.length, challenges.length * 4)
  assert.ok(!rejected.some(Boolean))
  assert.ok(actors.every(actor => actor === me.id))
  console.log("God socket verified persisted Settings, zero, false, private Undo, stale edits and storage denial.")
  // The baseline predates this helper export. Exercise the socket contract first.
  const { browserStorage } = await import("../admin-device-cases.ts")
  await browserStorage(f.store.home)
} finally {
  adminDisconnected(browser)
  channel.close()
  closeAdminSocket(other)
  f.close()
}
