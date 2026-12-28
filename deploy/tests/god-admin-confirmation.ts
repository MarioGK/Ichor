import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import type { Me } from "../../src/auth.ts"
import type { AdminResult } from "../../src/admin-protocol.ts"
import { capabilityFixture } from "../capability-fixture.ts"

const f = await capabilityFixture()
const { store, owner, member } = f
const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
const { captureAdminNote, acceptAdminTurn } = await import("../../src/admin/intake.ts")
const { bindAdminTurn, endAdminTurn, resolveAdmin, bindAdminPage } = await import("../../src/admin/binding.ts")
const { executeAdmin, undoAdmin } = await import("../../src/admin/execute.ts")
const { getAdmin } = await import("../../src/admin/journal.ts")
const { openAdmin, deliverAdmin, holdAdminConfirmation } = await import("../../src/admin/transport.ts")
const project = "foreign"
const saved = () => store.get("project", project)!
store.save("project", { ...saved(), fallback: "auto" })
const id = "setting.god.models.fallback"
const ask = { id, value: "ask" }
function connect(me: Me) {
  const frames: string[] = []
  let enter = "send"
  const page = { send(text: string) {
    const request = JSON.parse(text).adminDevice
    if (request) {
      if (request.kind === "apply") enter = request.value
      const reply = { ...request, kind: request.kind === "apply" ? "ack" : "readback",
        value: enter, revision: JSON.stringify(["enter", enter]) }
      queueMicrotask(() => void channel.receive({ kind: "device", reply }, 512))
    } else frames.push(text)
    return text.length
  } }
  openAdminSocket(page, me)
  const channel = openAdmin(page, me, () => true)
  const send = async (fields: object) => {
    const input = { requestId: crypto.randomUUID(), project, ...fields }
    await channel.receive(input, Buffer.byteLength(JSON.stringify(input)))
  }
  return { page, send, frames, last: () => JSON.parse(frames.at(-1)!).admin,
    close() { channel.close(); closeAdminSocket(page) } }
}
const phone = connect(owner), laptop = connect(owner), stranger = connect(member)
function start(client = phone) {
  const note = store.save("message", { id: store.newId(), project, by: owner.id, from: "you",
    text: "Stop switching models when I run out of quota", note: "open", at: Date.now() })
  captureAdminNote(client.page, owner, note, note.text)
  const run = { thread: store.newId(), server: "worker", link: "", model: saved().models.god, started: Date.now() }
  const reading = [note.id]
  store.save("project", { ...saved(), god: run, reading })
  acceptAdminTurn(project, false, [note], reading)
  const binding = bindAdminTurn(run)
  return { binding, settle() {
    store.save("message", { ...note, note: "done" })
    store.save("project", { ...saved(), reading: undefined, turns: undefined })
    assert.throws(() => resolveAdmin(binding))
    endAdminTurn(binding)
  } }
}
async function prepare(client = phone) {
  const turn = start(client)
  const result = await executeAdmin(turn.binding, { requestId: crypto.randomUUID(), changes: [ask] })
  assert.equal(result.status, "confirmation")
  assert.ok(result.previewId)
  return { ...turn, result, confirm: { kind: "confirm", previewId: result.previewId } }
}
async function held(client = phone) {
  const next = await prepare(client)
  assert.equal(holdAdminConfirmation(next.binding, next.result), true)
  next.settle()
  return next
}
const history = { kind: "history" }
try {
  const first = await prepare()
  const { binding, result, confirm } = first
  const altered = structuredClone(result)
  altered.items[0]!.proposed = "auto"
  assert.equal(holdAdminConfirmation(binding, altered), false)
  assert.equal(holdAdminConfirmation(binding, { ...result, expiresAt: Date.now() + 999999 }), false)
  assert.equal(phone.frames.length, 0)
  for (const kind of ["comparison", "answer", "clarification"] as const) {
    const card: AdminResult = { ...result, presentation: { kind, message: "Private question" } }
    assert.equal(deliverAdmin(binding, card), "Check your private settings.")
    assert.equal(phone.last().result.presentation.kind, kind)
    assert.equal(phone.last().result.previewId, undefined)
    assert.equal(phone.last().result.undo, false)
    await phone.send(confirm)
    assert.equal(saved().fallback, "auto")
  }
  deliverAdmin(binding, result)
  assert.equal(phone.last().result.previewId, confirm.previewId)
  assert.equal(phone.last().result.presentation.workspaceName, saved().name)
  assert.equal(holdAdminConfirmation(binding, result), false)
  first.settle()
  assert.equal((await executeAdmin(binding, { requestId: "expired", changes: [ask] })).status, "blocked")
  await stranger.send(confirm)
  await laptop.send(confirm)
  assert.equal(stranger.frames.length + laptop.frames.length, 0)
  await phone.send({ ...confirm, changes: [ask] })
  await phone.send({ ...confirm, project: "harbor" })
  assert.equal(saved().fallback, "auto")
  await phone.send(history)
  assert.equal(phone.last().pending[0].previewId, confirm.previewId)
  const count = phone.frames.length
  await Promise.all([phone.send(confirm), phone.send(confirm)])
  await phone.send(confirm)
  assert.equal(phone.frames.length, count + 1)
  const receipt = phone.last().result
  assert.equal(receipt.status, "verified")
  assert.equal(saved().fallback, "ask")
  const page = bindAdminPage(phone.page, owner, project, () => true)
  assert.equal(getAdmin(resolveAdmin(page), receipt.operationId)?.source, "god")
  await laptop.send(history)
  assert.equal(laptop.last().history[0].operationId, receipt.operationId)
  assert.deepEqual(laptop.last().pending, [])

  const undo = start(laptop)
  const reverse = await undoAdmin(undo.binding, receipt.operationId)
  assert.equal(holdAdminConfirmation(undo.binding, reverse), true)
  undo.settle()
  await laptop.send({ kind: "confirm", previewId: reverse.previewId })
  assert.equal(laptop.last().result.status, "verified")
  assert.equal(saved().fallback, "auto")
  const cancelled = await held()
  await phone.send({ ...cancelled.confirm, kind: "cancel" })
  await phone.send(cancelled.confirm)
  assert.equal(phone.last().result.status, "cancelled")
  const stale = await held()
  store.saveQuiet("project", { ...saved(), fallback: "ask" })
  store.save("project", { ...saved(), fallback: "auto" })
  await phone.send(stale.confirm)
  assert.equal(phone.last().result.status, "blocked")
  const expired = await held()
  const clock = spyOn(Date, "now").mockReturnValue(expired.result.expiresAt! + 1)
  try { await phone.send(expired.confirm) } finally { clock.mockRestore() }
  assert.equal(phone.last().result.status, "blocked")
  const detached = connect(owner)
  const abandoned = await held(detached)
  detached.close()
  await phone.send(abandoned.confirm)
  assert.equal(saved().fallback, "auto")

  const device = await executeAdmin(page, { requestId: "enter", changes: [{ id: "setting.ichor.you.enter", value: "line" }] })
  assert.equal(device.status, "verified")
  assert.ok(device.operationId)
  await phone.send(history)
  assert.ok(phone.frames.at(-1)!.includes(device.operationId))
  await laptop.send(history)
  assert.ok(!laptop.frames.at(-1)!.includes(device.operationId))

  const again = await held()
  await phone.send(again.confirm)
  const op = phone.last().result.operationId
  assert.ok(op)
  store.save("project", { ...saved(), fallback: "auto" })
  store.save("project", { ...saved(), fallback: "ask" })
  await laptop.send({ kind: "undo", operationId: op })
  assert.equal(laptop.last().result.status, "blocked")
  store.save("project", { ...saved(), fallback: "auto" })
  const revoked = await held()
  store.savePeople(project, [member.id], [])
  await stranger.send(history)
  assert.deepEqual(stranger.last().history, [])
  assert.deepEqual(stranger.last().pending, [])
  store.savePeople(project, [], [])
  await phone.send(revoked.confirm)
  assert.equal(saved().fallback, "auto")
  const logout = await held()
  f.sessions.del(owner.session)
  await phone.send(logout.confirm)
  assert.equal(saved().fallback, "auto")
  assert.ok(!stranger.frames.join("").includes(receipt.operationId))
} finally {
  phone.close()
  laptop.close()
  stranger.close()
  f.close()
}
console.log("God confirmations survive settlement with private receipts, exact values, single use and conflict-safe Undo.")
