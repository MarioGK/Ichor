import assert from "node:assert/strict"
import type { Me } from "../../src/auth.ts"
import type { AdminResult } from "../../src/admin-protocol.ts"
import { capabilityFixture } from "../capability-fixture.ts"

assert.ok(await Bun.file(new URL("../../src/admin/transport.ts", import.meta.url)).exists(),
  "Authenticated pages need a private administration transport for previews, confirmations and history.")
const f = await capabilityFixture()
const { openAdmin, deliverAdmin } = await import("../../src/admin/transport.ts")
const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
const { bindAdminPage, bindAdminTurn, resolveAdmin } = await import("../../src/admin/binding.ts")
const { deviceWriters } = await import("../../src/admin/device.ts")
const { docsFor } = await import("../../src/shared.ts")
const { search } = await import("../../src/search.ts")
const { owner, manager, member, store, canary } = f
const project = "harbor"
const marker = "private-proof-" + crypto.randomUUID()
const logs: unknown[] = []
const original = { log: console.log, warn: console.warn, error: console.error }
const capture = (...args: unknown[]) => { logs.push(args.map(String)) }
console.log = console.warn = console.error = capture
function connect(me: Me) {
  const frames: string[] = []
  const page = { send(text: string) { frames.push(text); return text.length } }
  openAdminSocket(page, me)
  let running = true
  const channel = openAdmin(page, me, () => running)
  const request = async (fields: object) => {
    const data = { project, requestId: crypto.randomUUID(), ...fields }
    await channel.receive(data, Buffer.byteLength(JSON.stringify(data)))
  }
  return { page, frames, request, channel, last: () => JSON.parse(frames.at(-1)!).admin,
    stop() { running = false }, close() { closeAdminSocket(page); channel.close() } }
}
const first = connect(owner), second = connect(owner), other = connect(member), scoped = connect(manager)
const all = [first, second, other, scoped]
try {
  const id = "setting.god.models.fallback"
  const preview = { kind: "preview", changes: [{ id, value: "ask" }] }
  const history = { kind: "history" }
  const binding = bindAdminPage(first.page, owner, project, () => true)
  const outcome: AdminResult = { requestId: crypto.randomUUID(), reason: marker, items: [], status: "blocked", undo: false }
  const { captureAdminNote, acceptAdminTurn } = await import("../../src/admin/intake.ts")
  const note = store.save("message", { id: store.newId(), project, by: owner.id, from: "you",
    text: "Check my settings", note: "open", at: Date.now() })
  captureAdminNote(first.page, owner, note, note.text)
  const run = { thread: store.newId(), server: "worker", link: "", model: f.project.models.god, started: Date.now() }
  const readingIds = [note.id]
  store.save("project", { ...f.project, god: run, reading: readingIds })
  acceptAdminTurn(project, false, [note], readingIds)
  const model = bindAdminTurn(run)
  assert.equal(resolveAdmin(model).audience, "shared")
  const shared = deliverAdmin(model, outcome)
  assert.equal(first.last().result.reason, marker)
  assert.ok(!shared.includes(marker))
  assert.ok(all.slice(1).every(p => !p.frames.length))
  deliverAdmin(model, { ...outcome, reason: canary })
  store.save("project", { ...f.project, reading: undefined })
  deliverAdmin(model, outcome)
  assert.equal(first.frames.length, 1)
  await first.request({ ...preview, changes: [{ id, value: canary }] })
  await first.request({ ...preview, source: "human", actor: owner.id, device: marker })
  await other.request({ ...history, project: "foreign" })
  await other.channel.receive(history, 65537)
  assert.equal(other.frames.length, 0)

  await first.request(preview)
  const previewId = first.last().result.previewId
  assert.ok(previewId)
  const confirm = { kind: "confirm", previewId }
  await second.request(confirm)
  await other.request(confirm)
  await first.request({ ...confirm, project: "dock" })
  await first.request({ ...confirm, source: "god" })
  assert.equal(store.get("project", project)?.fallback, "auto")
  assert.equal(second.frames.length + other.frames.length, 0)
  await first.request(confirm)
  const receipt = first.last().result
  assert.equal(receipt.status, "verified")
  assert.equal(store.get("project", project)?.fallback, "ask")
  const n = first.frames.length
  await first.request(confirm)
  assert.equal(first.frames.length, n)
  await first.request(history)
  assert.equal(first.last().history[0].operationId, receipt.operationId)
  assert.ok(!/workingCopy|inverse|session|identity|resource/.test(first.frames.at(-1)!))
  await other.request(history)
  assert.deepEqual(other.last().history, [])
  await second.request({ ...history, project: "dock" })
  assert.deepEqual(second.last().history, [])
  const { subscribeAdmin, sendAdmin } = await import("../../src/web/admin-channel.ts")
  const { adminConnected, adminDisconnected, receiveAdmin } = await import("../../src/web/admin-socket.ts")
  // Deliver the real Undo reply without the later history refresh. The same
  // snapshot must show the verified reversal and remove its confirmation.
  const outgoing: string[] = []
  const phone = { readyState: 1, send(text: string) { outgoing.push(text) } } as unknown as WebSocket
  adminConnected(phone)
  let snapshot: import("../../src/web/game/admin-model.ts").AdminSnapshot
  const stop = subscribeAdmin(s => { snapshot = s }, { workspaceId: project, actorId: owner.id })
  assert.ok(receiveAdmin(phone, first.frames.at(-1)!))
  const review = sendAdmin({ kind: "undo", id: receipt.operationId, changeId: receipt.operationId })
  const undo = JSON.parse(outgoing.at(-1)!).admin
  assert.equal(undo.kind, "undo")
  await first.request(undo)
  const undoId = first.last().result.previewId
  assert.ok(undoId)
  assert.ok(receiveAdmin(phone, first.frames.at(-1)!))
  assert.equal((await review).status, "pending_confirmation")
  assert.equal(JSON.parse(outgoing.at(-1)!).admin.kind, "undo")
  assert.equal(snapshot!.confirmations[0]?.id, undoId)
  const reversal = sendAdmin({ kind: "confirm", id: undoId, previewId: undoId, revision: undoId })
  const command = JSON.parse(outgoing.at(-1)!).admin
  assert.equal(command.kind, "confirm")
  await first.request(command)
  assert.ok(receiveAdmin(phone, first.frames.at(-1)!))
  assert.ok((await reversal).ok)
  assert.equal(snapshot!.history[0]?.status, "verified")
  assert.equal(snapshot!.history[0]?.id, first.last().result.operationId)
  assert.deepEqual(snapshot!.confirmations, [])
  // A competing workspace save consumes the stale review without a journal row.
  await first.request(preview)
  const staleId = first.last().result.previewId
  assert.ok(staleId)
  assert.ok(receiveAdmin(phone, first.frames.at(-1)!))
  const current = store.get("project", project)!
  store.save("project", { ...current, name: "Renamed" })
  const stale = sendAdmin({ kind: "confirm", id: staleId, previewId: staleId, revision: staleId })
  const staleCommand = JSON.parse(outgoing.at(-1)!).admin
  assert.equal(staleCommand.previewId, staleId)
  await first.request(staleCommand)
  assert.equal(first.last().result.status, "blocked")
  assert.ok(receiveAdmin(phone, first.frames.at(-1)!))
  assert.equal((await stale).ok, false)
  assert.deepEqual(snapshot!.confirmations, [])
  assert.equal(snapshot!.history[0]?.status, "failed")
  assert.equal(snapshot!.history[0]?.id, staleCommand.requestId)
  assert.deepEqual(JSON.parse(outgoing.at(-1)!).admin, staleCommand)
  stop()
  adminDisconnected(phone)
  assert.equal(store.get("project", project)?.fallback, "auto")

  await first.request(preview)
  const cancelled = first.last().result.previewId
  assert.ok(cancelled)
  await first.request({ kind: "cancel", previewId: cancelled })
  assert.equal(first.last().result.status, "cancelled")
  await first.request({ kind: "confirm", previewId: cancelled })
  assert.equal(store.get("project", project)?.fallback, "auto")

  const change = { id: "setting.ichor.you.enter", value: "line" }
  const writer = deviceWriters.find(w => w.ids.includes(change.id))!
  const reading = writer.read(resolveAdmin(binding), change)
  const challenge = JSON.parse(first.frames.at(-1)!).adminDevice
  assert.ok(challenge.challenge)
  const reply = (value: string) => ({ kind: "device", reply: { ...challenge, kind: "readback", value,
    revision: JSON.stringify(["enter", value]) } })
  await second.channel.receive(reply("line"), 512)
  await first.channel.receive(reply("send"), 512)
  assert.equal((await reading).value, "send")

  await scoped.request(history)
  assert.deepEqual(scoped.last().history, [])
  const inFlight = scoped.request(preview)
  store.savePeople(project, [member.id, manager.id], [], [])
  await inFlight
  assert.equal(scoped.last().kind, "clear")
  store.savePeople(project, [member.id], [])
  const count = scoped.frames.length
  await scoped.request(history)
  await scoped.request(confirm)
  assert.equal(scoped.frames.length, count)

  await first.request(preview)
  const revoked = first.last().result.previewId
  assert.ok(revoked)
  const client = { readyState: 1, send() {} } as unknown as WebSocket
  const another = { readyState: 1, send() {} } as unknown as WebSocket
  let visible = ""
  adminConnected(client)
  const unsubscribe = subscribeAdmin(s => { visible = JSON.stringify(s) }, { workspaceId: project, actorId: owner.id })
  const frame = first.frames.at(-1)!
  assert.ok(receiveAdmin(client, frame))
  assert.ok(visible.includes(revoked))
  const pending = sendAdmin({ kind: "cancel", id: revoked })
  adminDisconnected(client)
  assert.equal((await pending).ok, false)
  adminConnected(another)
  assert.ok(receiveAdmin(client, frame))
  assert.ok(!visible.includes(revoked))
  unsubscribe()
  adminDisconnected(another)

  f.sessions.del(owner.session)
  const before = first.frames.length
  await first.request({ kind: "confirm", previewId: revoked })
  await first.request(history)
  deliverAdmin(binding, outcome)
  assert.equal(first.frames.length, before)
  assert.equal(store.get("project", project)?.fallback, "auto")
  other.stop()
  const last = other.frames.length
  await other.request(history)
  assert.equal(other.frames.length, last)
  for (const page of all) assert.ok(!page.frames.join("").includes(canary))
  const publicData = JSON.stringify([logs, docsFor(member), search(member, { project, text: marker }),
    ...all.slice(1).map(p => p.frames)])
  for (const secret of [marker, previewId, receipt.operationId, challenge.challenge, owner.session])
    assert.ok(!publicData.includes(secret))
  assert.ok(!JSON.stringify(logs).includes(canary))
} finally {
  Object.assign(console, original)
  all.forEach(p => p.close())
  f.close()
}
console.log("Private previews, receipts, Undo, device origin and revocation verified.")
