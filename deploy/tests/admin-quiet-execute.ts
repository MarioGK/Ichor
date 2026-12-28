import assert from "node:assert/strict"
import { adminFixture } from "../admin-fixture.ts"
import type { DeviceRequest, QuietRequest } from "../../src/admin-device-protocol.ts"

// The old executor rejects the pair before sending a frame, so only the socket needs the new helpers.
const { deviceRevision, quietRequest, quietRevision } = await import("../../src/admin-device-protocol.ts")

const f = await adminFixture()
const { handleDeviceReply } = await import("../../src/admin/device.ts")
const { getAdmin, recoverAdmin } = await import("../../src/admin/journal.ts")
const { transferConfirmation, previewAdmin, executeAdmin, undoAdmin, confirmAdmin } = await import("../../src/admin/execute.ts")
const { bindAdminPage, resolveAdmin, endAdminTurn } = await import("../../src/admin/binding.ts")
const { openAdminSocket } = await import("../../src/admin/origin.ts")
const { privateTable } = await import("../../src/private-store.ts")
const start = "setting.ichor.notifications.from", end = "setting.ichor.notifications.to"
const changes = [{ id: start, value: "23:10" }, { id: end, value: "06:30" }]
const initial = { from: "22:00", to: "07:00" }
let value = { ...initial }, version = 1
const revision = () => quietRevision(value, version.toString(16).padStart(64, "0"))
const requests: (QuietRequest | DeviceRequest)[] = []
const writes = () => requests.filter(r => r.kind === "apply")
let pause = false, interrupt = false
const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
let failure: unknown
Object.assign(f.socket, { send(raw: string) {
  const r: QuietRequest | DeviceRequest = JSON.parse(raw).adminDevice
  requests.push(r)
  void (async () => {
    const { kind, ...rest } = r
    const envelope = { operation: rest.operation, challenge: rest.challenge, field: rest.field,
      expires: rest.expires, expectedRevision: rest.expectedRevision }
    const answer = (reply: object) => {
      assert.equal(handleDeviceReply({}, reply), false)
      assert.equal(handleDeviceReply(f.socket, { ...reply, operation: crypto.randomUUID() }), false)
      assert.equal(handleDeviceReply(f.socket, reply), true)
      assert.equal(handleDeviceReply(f.socket, reply), false)
    }
    if (r.field !== "quietHours") {
      assert.equal(r.kind, "read")
      assert.ok(r.field === "from" || r.field === "to")
      answer({ ...envelope, kind: "readback", value: value[r.field], revision: deviceRevision(r.field, value[r.field]) })
      return
    }
    assert.ok(quietRequest(r))
    const unavailable = { ...envelope, kind: "unavailable", value: null }
    if (r.expectedRevision !== null && r.expectedRevision !== revision()) return answer(unavailable)
    if (r.kind === "apply") {
      if (pause) { entered.resolve(); await resume.promise }
      value = { ...r.value }
      version++
      if (interrupt) {
        const wrong = { ...value, to: "05:59" }
        assert.equal(handleDeviceReply(f.socket, { ...envelope, kind: "ack", value: wrong,
          revision: quietRevision(wrong, "b".repeat(64)) }), false)
        return answer(unavailable)
      }
    }
    const reply = { ...envelope, kind: kind === "apply" ? "ack" : "readback", value, revision: revision() }
    assert.equal(handleDeviceReply(f.socket, { ...reply, value: { from: value.from } }), false)
    answer(reply)
  })().catch(error => { failure = error })
  return 1
} })

try {
  for (const invalid of [
    [{ id: start, value: "24:10" }, changes[1]!], [changes[0]!, { id: end, value: "06:60" }],
    [changes[0]!, changes[0]!], [{ ...changes[0]!, target: "private" }, changes[1]!],
    [...changes, { id: "setting.ichor.notifications.quiet", value: true }],
    [changes[0]!, { id: "setting.ichor.look.sound", value: false }],
  ]) assert.equal((await f.preview(invalid)).status, "blocked")
  assert.equal(requests.length, 0)

  const foreign = {}
  openAdminSocket(foreign, f.owner)
  const page = bindAdminPage(foreign, f.owner, f.project.id, () => true)
  const expired = bindAdminPage(f.socket, f.owner, f.project.id, () => true)
  endAdminTurn(expired)
  assert.equal((await executeAdmin(expired, { requestId: "expired", changes })).status, "blocked")
  assert.equal(requests.length, 0)
  const stale = await previewAdmin(f.binding, changes, true)
  assert.equal(stale.status, "confirmation", "A valid quiet-hours pair must preview together for confirmation")
  assert.throws(() => transferConfirmation(f.binding, page, stale))
  transferConfirmation(f.binding, f.human, stale)
  version++
  assert.equal((await f.confirm(stale.previewId!)).status, "blocked")
  assert.equal(writes().length, 0)

  const plan = await f.preview([...changes].reverse())
  assert.deepEqual(plan.items.map(i => i.id), [start, end])
  pause = true
  const request = { requestId: plan.requestId, changes }
  const running = executeAdmin(f.binding, { ...request, previewId: plan.previewId })
  await Promise.race([entered.promise, running.then(result => assert.fail(result.reason))])
  for (const id of [start, end]) {
    const other = await executeAdmin(f.binding, { requestId: crypto.randomUUID(), changes: [{ id, value: "10:00" }] })
    assert.equal(other.status, "conflict")
  }
  pause = false
  resume.resolve()
  const result = await running
  assert.ifError(failure)
  assert.equal(result.status, "verified")
  assert.deepEqual(result.items.map(i => [i.before, i.after, i.undo]), [["22:00", "23:10", true], ["07:00", "06:30", true]])
  assert.equal(writes().length, 1)
  assert.equal(requests.at(-1)?.kind, "read")
  assert.equal(requests.at(-1)?.operation, writes()[0]!.operation)
  const op = result.operationId!, key = op + ".0"
  assert.equal((await executeAdmin(f.binding, { ...request, changes: [...changes].reverse() })).operationId, op)
  assert.equal(getAdmin(resolveAdmin(page), op), undefined)
  assert.equal((await undoAdmin(page, op)).status, "blocked")
  assert.equal(privateTable("admin_claim").has(op + ".1"), false)
  const receipts = privateTable("admin_receipt"), evidence = privateTable("admin_evidence")
  const proof = evidence.get(key)!
  assert.ok(proof.pair)
  // Restart after durable evidence but before publishing a receipt.
  receipts.del(key)
  evidence.set(key, { ...proof, pair: undefined })
  await recoverAdmin()
  const phases = () => getAdmin(f.context(), op)!.items.map(i => i.phase)
  assert.deepEqual(phases(), ["uncertain", "uncertain"])
  evidence.set(key, proof)
  await recoverAdmin()
  assert.deepEqual(phases(), ["verified", "verified"])
  assert.equal(writes().length, 1)
  version++
  assert.equal((await f.undo(op)).status, "blocked")
  version--
  assert.equal((await f.undo(op)).status, "verified")
  assert.deepEqual(value, initial)
  assert.deepEqual(phases(), ["reversed", "reversed"])
  assert.equal((await f.undo(op)).status, "blocked")
  assert.equal(writes().length, 2)
  assert.equal((await f.preview([{ id: start, value: value.from }, { id: end, value: value.to }])).status, "blocked")

  const review = await previewAdmin(f.binding, [{ id: start, value: value.from }, changes[1]!], true)
  transferConfirmation(f.binding, f.human, review)
  assert.equal((await confirmAdmin(page, review.previewId!)).status, "blocked")
  assert.equal((await f.confirm(review.previewId!)).status, "verified")
  assert.equal(writes().length, 3)
  interrupt = true
  const lost = { requestId: crypto.randomUUID(), changes }
  const pending = await executeAdmin(f.binding, lost)
  assert.equal(pending.status, "uncertain")
  assert.deepEqual(value, { from: "23:10", to: "06:30" })
  for (let n = 0; n < 5; n++) await recoverAdmin()
  assert.deepEqual(getAdmin(f.context(), pending.operationId!)!.items.map(i => i.attempts), [3, 3])
  const replay = await executeAdmin(f.binding, lost)
  assert.deepEqual(replay.items.map(i => [i.status, i.after, i.undo]), Array(2).fill(["uncertain", undefined, false]))
  assert.equal(writes().length, 4)
  assert.ifError(failure)
  console.log("Quiet hours verified together, guarded against single writes, replay, stale confirmation and interrupted recovery.")
} finally { f.close() }
