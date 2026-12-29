import assert from "node:assert/strict"
import type { AdminCase, AdminFixture } from "./admin-fixture.ts"
import type { Change, Context } from "../src/capabilities/types.ts"
import type { Writer } from "../src/admin/contracts.ts"
import { defaults } from "../src/rent-sizes.ts"

// The runner sets up the isolated store before any server module is loaded.
async function setup(f: AdminFixture) {
  const store = await import("../src/store.ts")
  assert.equal(store.db, undefined)
  const { resolveAdmin } = await import("../src/admin/binding.ts")
  const current = () => resolveAdmin(f.binding)
  const c = current()
  assert.ok(c.me.owner && c.project && c.audience === "private")
  const project = c.project.id
  const worker = "fleet-worker"
  store.save("server", { id: worker, on: true, ssh: null,
    load: { at: Date.now(), online: true, freeGb: 32, totalGb: 64, cores: 8, load1: 0, diskGb: 100 } })
  const { fleetWriters } = await import("../src/admin/fleet.ts")
  const { personalWriters } = await import("../src/admin/personal.ts")
  const writer = (id: string) => [...fleetWriters, ...personalWriters].find(w => w.ids.includes(id))!
  return { ...store, current, project, worker, writer }
}

async function denied(w: Writer, c: Context, x: Change) {
  await assert.rejects(w.apply(c, x, { operation: "denied", recheck: () => c }))
}

async function change(f: AdminFixture, x: Change, read: () => unknown) {
  const { previewAdmin, confirmAdmin } = await import("../src/admin/execute.ts")
  const before = structuredClone(read())
  assert.notDeepEqual(before, x.value)
  const preview = await previewAdmin(f.binding, [x])
  assert.ok(preview.previewId, preview.reason)
  if (x.id !== "order.inbox.priority") {
    assert.equal(preview.status, "confirmation")
    assert.match(preview.items[0]!.reason, /reservations/i)
  }
  assert.deepEqual(read(), before)
  const result = await confirmAdmin(f.human, preview.previewId)
  assert.equal(result.status, "verified", result.reason)
  assert.deepEqual(read(), x.value)
  if (x.id === "setting.god.servers.rule" || x.id === "setting.ichor.servers.use") {
    assert.ok(result.undo && result.operationId)
    const plan = await f.undo(result.operationId)
    assert.equal(plan.status, "confirmation", plan.reason)
    assert.ok(plan.previewId)
    const restored = await confirmAdmin(f.human, plan.previewId)
    assert.equal(restored.status, "verified", restored.reason)
    assert.deepEqual(read(), before)
  }
  return result
}

export const fleetCases: AdminCase[] = [
  { id: "setting.god.servers.rule", async run(f) {
    const { current, project, get, save, worker, writer } = await setup(f)
    const id = "setting.god.servers.rule"
    const p = get("project", project)!
    save("project", { ...p, rule: "any", servers: [worker] })
    await denied(writer(id), current(), { id, target: "other-project", value: "only" })
    await change(f, { id, value: "only" }, () => get("project", project)?.rule)
    assert.deepEqual(get("project", project)?.models, p.models)
  } },
  { id: "setting.god.servers.servers", async run(f) {
    const { current, project, get, save, worker, writer } = await setup(f)
    const id = "setting.god.servers.servers"
    save("project", { ...get("project", project)!, rule: "any", servers: [] })
    await denied(writer(id), current(), { id, value: ["absent-worker"] })
    await change(f, { id, value: [worker] }, () => get("project", project)?.servers)
  } },
  { id: "setting.ichor.servers.use", async run(f) {
    const { current, get, save, worker, writer } = await setup(f)
    const id = "setting.ichor.servers.use"
    save("server", { id: "other-rental", ssh: null, on: true,
      rented: { made: Date.now(), instance: "private-instance", project: "other-project", state: "awake" } })
    await denied(writer(id), current(), { id, target: "other-rental", value: false })
    assert.equal(get("server", "other-rental")?.on, true)
    const { entries } = await import("../src/capabilities/fleet.ts")
    save("settings", { ...get("settings", "main"), id: "main", rent: { ...defaults } })
    const rent = entries.find(e => e.id === "setting.ichor.rent.on")!
    const x = { id: rent.id, value: true }
    const preview = rent.adapter.simulate(current(), x)
    assert.equal(preview.after.current, true)
    assert.equal(preview.eligible, false)
    assert.equal(writer(rent.id), undefined)
    await denied(writer(id), current(), x)
    const { previewAdmin } = await import("../src/admin/execute.ts")
    assert.equal((await previewAdmin(f.binding, [x])).status, "blocked")
    assert.equal(get("settings", "main")?.rent.on, false)
    await change(f, { id, target: worker, value: false }, () => get("server", worker)?.on)
  } },
  { id: "order.server.quiet", async run(f) {
    const { current, get, worker, writer } = await setup(f)
    const id = "order.server.quiet"
    const x = { id, target: worker, value: { on: true, days: 14 } }
    await denied(writer(id), current(), { ...x, value: { on: true, days: 366 } })
    await assert.rejects(writer(id).apply(current(), x, { operation: "revoked", recheck() { throw Error("revoked") } }), /revoked/)
    assert.equal(get("server", worker)?.quietThreads, undefined)
    await change(f, x, () => get("server", worker)?.quietThreads)
  } },
]

export const personalCases: AdminCase[] = [
  { id: "setting.ichor.voice.words", async run(f) {
    const id = "setting.ichor.voice.words", x = { id, value: "OpenTofu" }
    const prior = [{ word: "Ichor", heard: ["itcher"] }]
    f.save("settings", { ...f.read("settings", "main"), words: prior })
    const review = await f.preview(x)
    assert.equal(review.status, "confirmation")
    assert.ok(review.previewId)
    assert.deepEqual(f.read("settings", "main").words, prior)
    const result = await f.confirm(review.previewId)
    assert.equal(result.status, "verified", result.reason)
    assert.equal(result.undo, false)
    assert.deepEqual(f.read("settings", "main").words, [...prior, { word: x.value, heard: [] }])
  } },
  { id: "order.inbox.priority", async run(f) {
    const { current, project, get, save, writer } = await setup(f)
    const c = current(), id = "order.inbox.priority", x = { id, value: 2 }
    const { context } = await import("../src/capabilities/access.ts")
    const { member, seen } = await import("../src/member.ts")
    const { undoAdmin } = await import("../src/admin/execute.ts")
    const owner = () => get("user", c.me.id)!
    save("user", { ...owner(), inboxPriority: { "other-project": 1 } })
    const shared = context(c.me, { project, audience: "shared" })
    await denied(writer(id), shared, x)
    await assert.rejects(writer(id).read(shared, x))
    await denied(writer(id), c, { ...x, target: "other-project" })
    const forged = { ...x, user: f.member.id }
    await denied(writer(id), c, forged)
    const result = await change(f, x, () => owner().inboxPriority?.[project])
    assert.ok(result.operationId)
    assert.equal(owner().inboxPriority?.["other-project"], 1)
    const view = seen(f.member)
    // The accepted owner turn must stay private. Exercise member projection
    // through a second workspace where both accounts actually belong.
    assert.ok(!view.gods.has(project))
    assert.ok(view.gods.has(f.sharedProject.id))
    assert.ok(!Object.hasOwn(member(view, "user", owner())!, "inboxPriority"))
    assert.throws(() => context(f.member, { project, audience: "private" }))
    const reader = context(f.member, { project: f.sharedProject.id, audience: "private" })
    await denied(writer(id), reader, x)
    await assert.rejects(writer(id).read(reader, x))
    await denied(writer("order.server.quiet"), reader, { id: "order.server.quiet", target: "fleet-worker", value: { on: true, days: 3 } })
    assert.equal(get("user", f.member.id)?.inboxPriority?.[project], undefined)
    const undo = await undoAdmin(f.human, result.operationId)
    assert.equal(undo.status, "verified", undo.reason)
    assert.deepEqual(owner().inboxPriority, { "other-project": 1 })
    const again = await change(f, x, () => owner().inboxPriority?.[project])
    assert.ok(again.operationId)
    // Even an edit to a different workspace advances the account revision.
    save("user", { ...owner(), inboxPriority: { ...owner().inboxPriority, "other-project": 2 } })
    assert.equal((await undoAdmin(f.human, again.operationId)).status, "blocked")
    assert.deepEqual(owner().inboxPriority, { "other-project": 2, [project]: 2 })
    save("user", { ...owner(), inboxPriority: { ...owner().inboxPriority, [project]: 1 } })
    assert.notEqual((await undoAdmin(f.human, again.operationId)).status, "verified")
    assert.equal(owner().inboxPriority?.[project], 1)
  } },
]
