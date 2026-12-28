import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import type { PolicyTerms } from "../../src/policy-protocol.ts"
import type { PolicyExecution } from "../../src/policies/execute.ts"
import { capabilityFixture } from "../capability-fixture.ts"

assert.ok(await Bun.file(new URL("../../src/policies/write-guard.ts", import.meta.url)).exists(),
  "Policy execution must bind the manual configuration before reserving a write.")

let now = Date.now()
const clock = spyOn(Date, "now").mockImplementation(() => now)
const f = await capabilityFixture()
const { store, owner } = f
const { policyStore: policies } = await import("../../src/policies/store.ts")
const { recordPartyQuota } = await import("../../src/policies/quota.ts")
const { observeEpisode } = await import("../../src/policies/episodes.ts")
const { executePolicy, observePolicy } = await import("../../src/policies/execute.ts")
const { startAdminRecovery, getAdmin, listAdmin } = await import("../../src/admin/journal.ts")
const { writers } = await import("../../src/admin/writers.ts")
const { bindAdminPage } = await import("../../src/admin/binding.ts")
const { openAdminSocket } = await import("../../src/admin/origin.ts")
const { undoAdmin, confirmAdmin } = await import("../../src/admin/execute.ts")
const { limited } = await import("../../src/models.ts")
const catalog = await import("../../src/catalog.ts")
const storage = await import("../../src/private-store.ts")
const source = "codex/gpt-6.3-astra", target = "codex/gpt-6.3-neon"
const party = { id: "setting.god.models.party", value: target }
const ask = { id: "setting.god.models.fallback", value: "ask" }
const writer = writers.get(party.id)!
const server = store.save("server", { id: "gamma", on: true, ssh: null,
  load: { at: now, online: true, cores: 8, freeGb: 24, totalGb: 32, load1: 0, diskGb: 100 } })
const listing = spyOn(catalog, "modelList").mockReturnValue({
  at: now, servers: [{ id: server.id, at: now, goodAt: now, ok: true, more: 0 }],
  models: [source, target, f.project.models.god].map(key => ({
    key, name: key, maker: "Fixture", levels: [], star: false,
    servers: [{ id: server.id, listed: true, can: true, levels: [] }],
  })),
})
const socket = {}
openAdminSocket(socket, owner)

async function setup(change = party, absent = false, budget = 1, routes = [source, target]) {
  const project = crypto.randomUUID()
  const initial = { ...f.project, id: project, models: { ...f.project.models, party: source },
    allowed: { party: routes } }
  if (absent) delete initial.fallback
  store.save("project", initial)
  const saved = () => store.get("project", project)!
  const before = structuredClone(saved())
  const c = f.context(owner, { project, audience: "private" })
  const terms: PolicyTerms = {
    project, conditions: [{ kind: "partyQuotaExhausted", sustainedMs: 100 }],
    actions: [change], maxActions: 2, budget: { changes: budget, usdCents: 0 }, cooldownMs: 100, durationMs: 5000,
  }
  if (change === party) terms.conditions.push({ kind: "replacementAvailable" })
  const draft = await policies.draft(c, { project, requestId: crypto.randomUUID(), action: "draft", terms })
  const { id, revision } = draft
  const ref = () => ({ id, revision, project, requestId: crypto.randomUUID() })
  const review = await policies.review(c, { ...ref(), action: "review" })
  await policies.authorize(c, { ...ref(), action: "authorize", reviewId: review.review!.id })
  limited.set(source, now + 300_000)
  const view = () => policies.inspect(c, id)[0]!
  const page = bindAdminPage(socket, owner, project, () => true)
  const sample = () => {
    recordPartyQuota(project, source, true, now)
    return observePolicy(project, change === party ? target : undefined)
  }
  sample()
  now += 101
  const evidence = sample()
  assert.ok(evidence)
  const occurrenceId = await observeEpisode(project, source, true, now, 60_000)
  assert.ok(occurrenceId)
  const input: PolicyExecution = { policyId: id, revision, occurrenceId, change, evidence }
  return { project, c, input, before, saved, view, page, ref, sample }
}

for (const absent of [true, false]) {
  const { input, before, saved, page, c, view } = await setup(ask, absent)
  const result = await executePolicy(input)
  assert.equal(result.status, "verified")
  assert.ok(result.undo && result.operationId)
  assert.deepEqual(saved(), { ...before, archived: before.archived, fallback: "ask" })
  const item = getAdmin(c, result.operationId)!.items[0]!
  assert.equal(item.inverse, absent ? null : "auto")
  assert.equal(item.after, "ask")
  assert.ok(!JSON.stringify([view(), result, item]).includes(f.canary))
  const undo = await undoAdmin(page, result.operationId)
  assert.equal(undo.status, "confirmation")
  assert.equal((await confirmAdmin(page, undo.previewId!)).status, "verified")
  assert.deepEqual(saved(), { ...before, archived: before.archived })
  assert.equal(Object.hasOwn(saved(), "fallback"), !absent)
}

{
  const { input, view, before, saved } = await setup(party, false, 0)
  assert.equal((await executePolicy(input)).status, "blocked")
  assert.deepEqual(saved(), before)
  assert.ok(!view().history.some(row => row.action === "reserve"))
}

{
  const { input, view, before, saved } = await setup(party, false, 1, [target])
  assert.equal((await executePolicy(input)).status, "blocked", "cannot drop an implicitly allowed primary")
  assert.deepEqual(saved(), before)
  assert.equal(view().remaining.changes, 1)
}

{
  const { input, view, before, saved } = await setup()
  assert.equal((await executePolicy({ ...input, occurrenceId: crypto.randomUUID() })).status, "blocked")
  const [a, b] = await Promise.all([executePolicy(input), executePolicy(input)])
  assert.equal([a, b].filter(r => r.status === "verified").length, 1)
  assert.equal(view().history.filter(r => r.action === "reserve").length, 1)
  assert.deepEqual(saved(), { ...before, archived: before.archived, models: { ...before.models, party: target } })
}

// Re-observing fresh quota after a manual change away and back must not
// silently transfer the old review to the new workspace revision.
{
  const { input, view, before, sample } = await setup()
  store.save("project", { ...before, fallback: "ask" })
  store.save("project", before)
  sample()
  now += 101
  const evidence = sample()
  assert.ok(evidence)
  assert.equal((await executePolicy({ ...input, evidence })).status, "blocked")
  assert.equal(view().remaining.changes, 1)
}

for (const fault of ["owner ABA", "workspace ABA", "revocation", "expiry", "hidden", "post-save", "verification"] as const) {
  const { input, c, view, ref, saved, before, project } = await setup()
  const apply = writer.apply
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const hook = spyOn(writer, "apply").mockImplementation(async (ctx, x, guard) => {
    if (fault === "owner ABA") {
      const account = store.get("user", owner.id)!
      store.save("user", { ...account, role: "guest" })
      store.save("user", account)
    }
    if (fault === "workspace ABA") {
      entered.resolve()
      await resume.promise
    }
    if (fault === "revocation") await policies.revoke(c, { ...ref(), action: "revoke" })
    if (fault === "expiry") now = view().expiresAt!
    if (fault === "hidden") return apply(ctx, x, { ...guard, beforeSave(next) {
      guard.beforeSave!({ ...next, routing: "another choice" })
    } })
    await apply(ctx, x, guard)
    if (fault === "post-save") throw Error("lost acknowledgement")
  })
  const verify = fault === "verification" ? spyOn(writer, "verify").mockReturnValueOnce(false) : undefined
  try {
    const pending = executePolicy(input)
    if (fault === "workspace ABA") {
      await Promise.race([entered.promise, pending.then(result => assert.fail("Writer not reached: " + result.status))])
      // A competing editor runs outside the policy writer's revision capture.
      try {
        store.save("project", { ...before, fallback: "ask" })
        store.save("project", before)
      } finally { resume.resolve() }
    }
    const result = await pending
    const wrote = fault === "post-save" || fault === "verification"
    assert.equal(result.status, wrote ? "uncertain" : "blocked", fault)
    assert.equal(hook.mock.calls.length, 1, fault)
    assert.equal(saved().models.party, wrote ? target : source, fault)
    assert.equal(saved().routing, before.routing)
    const revision = store.documentRevision("project", project)
    await startAdminRecovery()
    assert.equal(view().remaining.changes, 0)
    assert.equal(view().history.at(-1)?.result, wrote ? "uncertain" : "conflicted", fault)
    assert.equal((await executePolicy(input)).status, "blocked")
    assert.equal(store.documentRevision("project", project), revision)
    assert.equal(hook.mock.calls.length, 1)
  } finally { hook.mockRestore(); verify?.mockRestore() }
}

// Lose the acknowledgement of an immutable insert, including the interval
// between evidence and the terminal receipt. Recovery may only repair receipts.
for (const fault of ["reserve", "admin_intent", "admin_claim", "admin_evidence", "settle"] as const) {
  const { input, c, view, saved, project, page } = await setup()
  const create = storage.createPrivateOnce
  let interrupted = false
  const hook = spyOn(storage, "createPrivateOnce").mockImplementation(async (ns, id, value) => {
    const row = await create(ns, id, value)
    if (!interrupted && (ns === fault || ns === "policy_events" && value.kind === fault)) {
      interrupted = true
      throw Error("lost insert acknowledgement")
    }
    return row
  })
  try { assert.notEqual((await executePolicy(input)).status, "verified") }
  finally { hook.mockRestore() }
  assert.ok(interrupted, fault)
  const wrote = fault === "admin_evidence" || fault === "settle"
  assert.equal(saved().models.party, wrote ? target : source)
  const revision = store.documentRevision("project", project)
  const operation = listAdmin(c)[0]?.operationId
  await startAdminRecovery()
  await startAdminRecovery()
  const events = view().history
  assert.equal(events.filter(row => row.action === "reserve").length, 1)
  assert.equal(view().remaining.changes, 0)
  assert.equal(events.at(-1)?.result, wrote ? "verified" : "uncertain", fault)
  if (operation) assert.equal(events.at(-1)?.operationId, operation)
  assert.equal((await executePolicy(input)).status, "blocked")
  assert.equal(store.documentRevision("project", project), revision)
  assert.equal(listAdmin(c).length, fault === "reserve" ? 0 : 1)
  if (wrote) {
    assert.ok(operation)
    const after = saved()
    store.save("project", { ...after, models: { ...after.models, party: source } })
    store.save("project", after)
    assert.equal((await undoAdmin(page, operation)).status, "blocked")
  }
}
listing.mockRestore()
clock.mockRestore()
console.log("Policy writes preserve reviewed scope, absent fallback, manual edits and charged recovery identities")
