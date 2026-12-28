import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { spyOn } from "bun:test"
import type { AdminRequest } from "../../src/admin-protocol.ts"
import type { Me } from "../../src/auth.ts"
import { capabilityFixture } from "../capability-fixture.ts"

assert.ok(existsSync(new URL("../../src/admin/execute.ts", import.meta.url)),
  "Changing fallback to Ask me requires the shared administration executor and human confirmation.")
const f = await capabilityFixture()
const { store, project, owner, member } = f
const { openAdminSocket } = await import("../../src/admin/origin.ts")
const { bindAdminPage } = await import("../../src/admin/binding.ts")
const { previewAdmin, executeAdmin, confirmAdmin, undoAdmin } = await import("../../src/admin/execute.ts")
const { writers } = await import("../../src/admin/writers.ts")
const sockets: object[] = []
function page(me: Me, workspace = project.id) {
  const socket = {}
  sockets.push(socket)
  openAdminSocket(socket, me)
  return bindAdminPage(socket, me, workspace, () => true)
}
const root = page(owner), other = page(owner), guest = page(member)
const fallback = "setting.god.models.fallback"
const ask = { id: fallback, value: "ask" }
const priority = { id: "order.inbox.priority", value: 1 }
const saved = () => store.get("project", project.id)!
const rank = () => store.get("user", owner.id)!.inboxPriority?.[project.id]
const request = { requestId: "test", changes: [ask] }
let invoked = false
const trap = () => { invoked = true; throw Error("Accessor invoked") }
for (const input of [
  null, {}, { ...request, actor: owner.id }, { ...request, policy: "allow" },
  { ...request, get changes() { return trap() } }, new Proxy(request, { ownKeys: trap }),
  ...[[], Array(2), Array(33).fill(ask), [ask, { ...ask, target: project.id }],
    [ask, { id: "order.project", value: {} }], [{ ...ask, value: NaN }],
    [{ ...ask, value: JSON.parse('{"__proto__":{}}') }], [{ ...ask, target: "foreign" }],
    [{ ...ask, value: { order: "project" } }], [{ ...ask, order: "project" }],
    [{ ...ask, value: f.canary }], [{ ...ask, value: "a".repeat(8193) }],
    [{ id: "order.people.role", value: "owner" }]].map(changes => ({ ...request, changes })),
]) {
  const result = await executeAdmin(root, input as AdminRequest)
  assert.equal(result.status, "blocked")
  assert.ok(!JSON.stringify(result).includes(f.canary))
}
assert.equal(invoked, false)
assert.equal((await previewAdmin(guest, [ask, priority])).status, "blocked")
assert.equal(saved().fallback, "auto")

const draft = await executeAdmin(root, request)
assert.equal(draft.status, "confirmation")
assert.ok(draft.previewId)
assert.equal(saved().fallback, "auto")
assert.equal((await executeAdmin(root, { ...request, previewId: draft.previewId,
  changes: [{ ...ask, value: null }] })).status, "blocked")
for (const wrong of [other, guest, page(owner, "dock"), JSON.parse(JSON.stringify(root))]) {
  assert.equal((await confirmAdmin(wrong, draft.previewId)).status, "blocked")
}
draft.items[0]!.proposed = null
const [receipt, replay] = await Promise.all([confirmAdmin(root, draft.previewId), confirmAdmin(root, draft.previewId)])
assert.equal(receipt.status, "verified")
assert.equal(replay.status, "blocked")
assert.equal(saved().fallback, "ask")
assert.ok(receipt.operationId && receipt.undo)
assert.ok(!JSON.stringify(receipt).includes(f.canary))
assert.equal((await executeAdmin(root, request)).operationId, receipt.operationId)
assert.equal((await undoAdmin(guest, receipt.operationId)).status, "blocked")
const back = await undoAdmin(root, receipt.operationId)
assert.equal(back.status, "confirmation")
assert.equal(saved().fallback, "ask")
assert.equal((await confirmAdmin(root, back.previewId!)).status, "verified")
assert.equal(saved().fallback, "auto")
assert.equal((await undoAdmin(root, receipt.operationId)).status, "blocked")

const stale = await previewAdmin(root, [ask])
assert.ok(stale.previewId)
store.save("project", { ...saved(), fallback: "ask" })
store.save("project", { ...saved(), fallback: "auto" })
assert.equal((await confirmAdmin(root, stale.previewId)).status, "blocked")
const expired = await previewAdmin(root, [ask])
assert.ok(expired.previewId && expired.expiresAt)
const clock = spyOn(Date, "now").mockReturnValue(expired.expiresAt + 1)
try { assert.equal((await confirmAdmin(root, expired.previewId)).status, "blocked") }
finally { clock.mockRestore() }
assert.equal(saved().fallback, "auto")

const low = { requestId: "private", changes: [priority] }
assert.equal((await executeAdmin(root, low)).status, "verified")
assert.equal(rank(), 1)
assert.equal((await executeAdmin(root, { ...low, changes: [{ ...priority, value: 2 }] })).status, "blocked")
assert.equal(rank(), 1)

// Both real writes happen, but a failed independent check cannot count as success.
const batch = await previewAdmin(root, [ask, { ...priority, value: 2 }])
assert.ok(batch.previewId)
const verify = spyOn(writers.get(priority.id)!, "verify").mockReturnValue(false)
try {
  const result = await confirmAdmin(root, batch.previewId)
  assert.equal(result.status, "partial")
  assert.deepEqual(result.items.map(i => i.status), ["verified", "uncertain"])
  assert.equal(result.undo, false)
  assert.equal(saved().fallback, "ask")
  assert.equal(rank(), 2)
} finally { verify.mockRestore() }

// Simulate losing access to the persisted value only after a real mutation.
const dock = page(owner, "dock")
const dockPreview = await previewAdmin(dock, [ask])
assert.ok(dockPreview.previewId)
const workspace = writers.get(fallback)!
const read = workspace.read
const readback = spyOn(workspace, "read").mockImplementation(async (c, x) => {
  if (store.get("project", "dock")!.fallback === "ask") throw Error(f.canary)
  return read(c, x)
})
try {
  const result = await confirmAdmin(dock, dockPreview.previewId)
  assert.equal(store.get("project", "dock")!.fallback, "ask")
  assert.equal(result.status, "uncertain")
  assert.ok(!JSON.stringify(result).includes(f.canary))
} finally { readback.mockRestore() }

// Revoke during the writer's own wait, after admission and the durable claim.
const pending = await previewAdmin(guest, [{ ...ask, value: "auto" }])
assert.ok(pending.previewId)
const writer = writers.get(fallback)!
const apply = writer.apply
let reached = false
const wait = spyOn(writer, "apply").mockImplementation(async (c, x, guard) => {
  await Promise.resolve()
  reached = true
  store.savePeople(project.id, [f.manager.id], [], [f.manager.id])
  return apply(c, x, guard)
})
try {
  assert.notEqual((await confirmAdmin(guest, pending.previewId)).status, "verified")
  assert.ok(reached)
  assert.equal(saved().fallback, "ask")
} finally { wait.mockRestore() }
console.log("Private administration checks passed for confirmation, replay, undo, revocation and partial verification.")
