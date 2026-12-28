import assert from "node:assert/strict"
import { adminFixture } from "../admin-fixture.ts"

const id = "setting.god.routines.night"
const f = await adminFixture(id)
const { adminReceipt, previewAdmin, transferConfirmation } = await import("../../src/admin/execute.ts")
const { endAdminTurn, resolveAdmin } = await import("../../src/admin/binding.ts")
const { getAdmin } = await import("../../src/admin/journal.ts")
const project = f.project.id
const current = () => f.get("project", project)!
const revision = () => f.store.documentRevision("project", project)
const chat = () => f.store.saveQuiet("project", { ...current(), godWaitSeq: (current().godWaitSeq ?? 0) + 1 })

async function handoff() {
  const plan = await f.preview({ id, value: false })
  assert.equal(plan.status, "confirmation", plan.reason)
  assert.ok(plan.previewId)
  assert.equal(plan.items[0]?.before, true)
  transferConfirmation(f.binding, f.human, plan)
  return plan.previewId
}

async function blocked(token: string) {
  const before = revision()
  assert.equal((await f.confirm(token)).status, "blocked")
  assert.equal(revision(), before)
}

try {
  f.save("project", { ...current(), care: true })
  const manual = await handoff()
  f.save("project", { ...current(), name: "Edited" })
  chat()
  await blocked(manual)

  const restored = await handoff()
  f.save("project", { ...current(), care: false })
  f.save("project", { ...current(), care: true })
  chat()
  await blocked(restored)

  // Recreating the same isolated record breaks continuity even with identical values.
  const gap = await handoff()
  const old = current()
  f.store.remove("project", project)
  f.save("project", old)
  chat()
  await blocked(gap)

  const token = await handoff()
  const before = revision()
  endAdminTurn(f.binding)
  chat()
  f.save("project", { ...current(), reading: undefined, god: { ...f.run, ended: Date.now() } })
  assert.ok(revision() > before)
  assert.equal(current().care, true)
  const result = await f.confirm(token)
  assert.equal(result.status, "verified", result.reason)
  assert.ok(result.operationId)
  assert.equal(current().care, false)
  assert.equal(current().name, "Edited")
  const page = resolveAdmin(f.human)
  assert.equal(f.inspect(page, id)?.current, false)
  const receipt = adminReceipt(page, getAdmin(page, result.operationId)!)
  assert.equal(receipt.items[0]?.before, true)
  assert.equal(receipt.items[0]?.after, false)
  await blocked(token)

  // Care has manual recovery only. Exercise the same project's Undo guard
  // with a reversible setting, without granting care an automatic inverse.
  assert.equal(receipt.undo, false)
  assert.equal((await f.undo(result.operationId)).status, "blocked")
  assert.equal(current().care, false)
  async function rename() {
    const plan = await previewAdmin(f.human, [{ id: "setting.god.general.name", value: "Dawn" }])
    assert.equal(plan.status, "confirmation", plan.reason)
    const saved = await f.confirm(plan.previewId!)
    assert.equal(saved.status, "verified", saved.reason)
    assert.ok(saved.undo && saved.operationId)
    assert.equal(current().name, "Dawn")
    return saved.operationId
  }
  const safe = await rename()
  chat()
  const undo = await f.undo(safe)
  assert.equal(undo.status, "confirmation", undo.reason)
  assert.equal((await f.confirm(undo.previewId!)).status, "verified")
  assert.equal(current().name, "Edited")
  const unsafe = await rename()
  f.save("project", { ...current(), name: "Manual" })
  f.save("project", { ...current(), name: "Dawn" })
  chat()
  assert.equal((await f.undo(unsafe)).status, "blocked")
  assert.equal(current().name, "Dawn")

  const pending = await previewAdmin(f.human, [{ id, value: true }])
  assert.equal(pending.status, "confirmation", pending.reason)
  f.store.savePeople(project, [f.member.id], [])
  f.store.savePeople(project, [], [])
  await blocked(pending.previewId!)
  assert.equal(current().care, false)
  console.log("Care confirmed across chat saves, private receipt verified, stale changes and unsafe Undo refused")
} finally { f.close() }
