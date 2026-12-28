import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import type { PolicyTerms, PolicyView } from "../../src/policy-protocol.ts"
import type { PolicyExecution } from "../../src/policies/execute.ts"
import { capabilityFixture } from "../capability-fixture.ts"

assert.ok(await Bun.file(new URL("../../src/policies/execute.ts", import.meta.url)).exists(),
  "A reviewed Party change requires a server-side policy executor.")
assert.ok(await Bun.file(new URL("../../src/policies/store.ts", import.meta.url)).exists(),
  "Policy execution requires durable reservations before a workspace write.")

let now = Date.now()
const clock = spyOn(Date, "now").mockImplementation(() => now)
const f = await capabilityFixture()
const { store, owner, project: original } = f
const { policyStore: policies, createPolicyStore } = await import("../../src/policies/store.ts")
const { observePolicy, executePolicy } = await import("../../src/policies/execute.ts")
const { recordPartyQuota } = await import("../../src/policies/quota.ts")
const { limited } = await import("../../src/models.ts")
const catalog = await import("../../src/catalog.ts")
const { writers } = await import("../../src/admin/writers.ts")
const { beginAdmin, getAdmin, startAdminRecovery } = await import("../../src/admin/journal.ts")
const { bindAdminPage } = await import("../../src/admin/binding.ts")
const { openAdminSocket } = await import("../../src/admin/origin.ts")
const { undoAdmin, confirmAdmin, executeAdmin } = await import("../../src/admin/execute.ts")
const { observeEpisode } = await import("../../src/policies/episodes.ts")
const project = original.id, socket = {}
openAdminSocket(socket, owner)
const page = bindAdminPage(socket, owner, project, () => true)
const c = f.context(owner, { project, audience: "private" })
const source = "codex/gpt-6.3-astra", target = "codex/gpt-6.3-neon"
const change = { id: "setting.god.models.party", value: target }
const writer = writers.get(change.id)!
const server = store.save("server", { id: "gamma", on: true, ssh: null,
  load: { at: now, online: true, cores: 8, freeGb: 24, totalGb: 32, load1: 0, diskGb: 100 } })
const listing = spyOn(catalog, "modelList").mockReturnValue({
  at: now, servers: [{ id: server.id, at: now, goodAt: now, ok: true, more: 0 }],
  models: [source, target, original.models.god].map(key => ({
    key, name: key, maker: "Fixture", levels: [], star: false,
    servers: [{ id: server.id, listed: true, can: true, levels: [] }],
  })),
})
const saved = () => store.get("project", project)!
function reset(routes = [source, target]) {
  limited.set(source, now + 300_000)
  store.save("project", { ...original, models: { ...original.models, party: source }, allowed: { party: routes } })
  recordPartyQuota(project, source, true, now)
}
const terms: PolicyTerms = {
  project, conditions: [{ kind: "partyQuotaExhausted", sustainedMs: 100 }, { kind: "replacementAvailable" }],
  recoveryMs: 1, actions: [change], maxActions: 2, budget: { changes: 2, usdCents: 0 }, cooldownMs: 100, durationMs: 5000,
}
const ref = ({ id, revision }: PolicyView) => ({ project, id, revision, requestId: crypto.randomUUID() })
let occurrenceId: string
async function active() {
  // Independent guard scenarios must relinquish the previous workspace grant.
  for (const old of policies.inspect(c)) if (old.status === "active")
    await policies.pause(c, { ...ref(old), action: "pause" })
  const draft = await policies.draft(c, { project, requestId: crypto.randomUUID(), action: "draft", terms })
  // Each scenario starts after a complete recovery, including those that
  // exercise the same model twice. Never manufacture an episode identifier.
  await observeEpisode(project, source, false, ++now, 1)
  await observeEpisode(project, source, false, ++now, 1)
  const episode = await observeEpisode(project, source, true, ++now, 1)
  assert.ok(episode)
  occurrenceId = episode
  reset()
  const review = await policies.review(c, { ...ref(draft), action: "review" })
  return policies.authorize(c, { ...ref(review), action: "authorize", reviewId: review.review!.id })
}
function sample(view: PolicyView): PolicyExecution {
  assert.ok(observePolicy(project, target))
  now += 101
  recordPartyQuota(project, source, true, now)
  const evidence = observePolicy(project, target)
  assert.ok(evidence)
  return { policyId: view.id, revision: view.revision, occurrenceId, change, evidence }
}
const history = (v: PolicyView) => policies.inspect(c, v.id)[0]!.history

reset()
const first = await active(), request = sample(first)
await assert.rejects(beginAdmin(c, { source: "policy", policy: first.id, turn: "fake", requestId: "fake",
  identity: "0".repeat(64), items: [{ id: change.id, resource: { kind: "project", id: project },
    revision: store.documentRevision("project", project), before: source, after: target, reversible: true }] }))
for (const input of [
  structuredClone(request), { ...request, actor: owner.id }, { ...request, cost: { changes: 0 } },
  { ...request, change: { ...change, target: "dock" } }, { ...request, change: { ...change, value: source } },
  ...["order.project.allowed.party", "setting.god.models.judge", "setting.god.models.sets",
    "order.people.role", "order.rent", "control.policy.authorize", "control.policy.edit", "control.voice.speed",
    "move.approve", "order.delete"].map(id => ({ ...request, change: { ...change, id } })),
]) assert.equal((await executePolicy(input)).status, "blocked")
assert.equal((await executeAdmin(page, { requestId: "fake", changes: [change], source: "policy" } as
  Parameters<typeof executeAdmin>[1])).status, "blocked")
assert.equal(history(first).some(h => h.action === "reserve"), false)
reset([target])
assert.equal((await executePolicy(sample(first))).status, "blocked", "implicit loss of a Party route")
reset()
const early = observePolicy(project, target)!
assert.equal((await executePolicy({ ...request, evidence: early })).status, "blocked")
const old = sample(first)
reset()
assert.equal((await executePolicy(old)).status, "blocked", "even an equal replacement invalidates observations")

// Simulate a future writer introducing an unreviewed field after preview.
const guarded = await active()
const applyReal = writer.apply
const extra = spyOn(writer, "apply").mockImplementation(async (ctx, x, guard) => {
  return applyReal(ctx, x, { ...guard, beforeSave(next) {
    guard.beforeSave!({ ...next, models: { ...next.models, judge: target } })
  } })
})
try {
  assert.equal((await executePolicy(sample(guarded))).status, "blocked")
  assert.equal(extra.mock.calls.length, 1)
  assert.equal(saved().models.judge, original.models.judge)
  assert.equal(saved().models.party, source)
} finally { extra.mockRestore() }

// Stop at the last asynchronous boundary inside the real executor. A refused
// attempt must release the journal target for the next independent operation.
async function barrier(input: PolicyExecution, interrupt: () => Promise<void>, after = false) {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const apply = writer.apply
  const hook = spyOn(writer, "apply").mockImplementation(async (...args) => {
    if (after) await apply(...args)
    entered.resolve()
    await resume.promise
    if (!after) await apply(...args)
  })
  try {
    const pending = executePolicy(input)
    await Promise.race([entered.promise, pending.then(result => assert.fail("Writer not reached: " + result.status))])
    try { await interrupt() } finally { resume.resolve() }
    return await pending
  } finally { hook.mockRestore() }
}

for (const stop of ["pause", "revoke", "edit", "expiry", "owner", "manual", "quota", "availability"] as const) {
  reset()
  const view = await active(), input = sample(view)
  const account = store.get("user", owner.id)!
  const result = await barrier(input, async () => {
    switch (stop) {
      case "pause": await policies.pause(c, { ...ref(view), action: stop }); break
      case "revoke": await policies.revoke(c, { ...ref(view), action: stop }); break
      case "edit": await policies.edit(c, { ...ref(view), action: stop, terms: { ...terms, maxActions: 1 } }); break
      case "expiry": now = view.expiresAt!; break
      case "owner": store.save("user", { ...account, role: "guest" }); break
      case "manual": store.save("project", { ...saved(), models: { ...saved().models, party: original.models.god } }); break
      case "quota": limited.delete(source); recordPartyQuota(project, source, false, ++now); break
      case "availability": store.save("server", { ...server, on: false }); break
    }
  })
  assert.notEqual(result.status, "verified", stop)
  assert.equal(saved().models.party, stop === "manual" ? original.models.god : source, stop)
  store.save("user", account)
  store.save("server", server)
  if (stop === "owner") await startAdminRecovery()
}

reset()
const once = await active(), job = sample(once)
const before = structuredClone(saved())
const result = await barrier(job, async () => {
  assert.equal(saved().models.party, target)
  await policies.pause(c, { ...ref(once), action: "pause" })
}, true)
assert.equal(result.status, "verified")
assert.ok(result.operationId && result.undo)
assert.deepEqual(saved(), { ...before, archived: before.archived, models: { ...before.models, party: target } })
const record = getAdmin(c, result.operationId)!
assert.equal(record.actor, owner.id)
assert.equal(record.reason, "policy")
assert.equal(record.items[0]!.before, source)
assert.equal(record.items[0]!.after, target)
assert.ok(!JSON.stringify([result, record, history(once)]).includes(f.canary))
assert.deepEqual(history(once).find(h => h.action === "reserve")?.evidence, job.evidence)
assert.equal(history(once).at(-1)?.operationId, result.operationId)
const undo = await undoAdmin(page, result.operationId)
assert.equal(undo.status, "confirmation")
assert.equal((await confirmAdmin(page, undo.previewId!)).status, "verified")
assert.equal(saved().models.party, source)

reset()
const retry = await active()
const race = sample(retry)
const results = await Promise.all([executePolicy(race), executePolicy(race)])
assert.equal(results.filter(r => r.status === "verified").length, 1)
const operation = results.find(r => r.status === "verified")!.operationId!
reset()
assert.equal((await undoAdmin(page, operation)).status, "blocked")
await startAdminRecovery()
assert.equal((await executePolicy(sample(retry))).status, "blocked")
assert.equal(createPolicyStore().inspect(c, retry.id)[0]!.remaining.changes, 1)

// Lose settlement after a verified save. Recovery links the existing receipt
// without requiring a new observation, active policy or second write.
reset()
const crash = await active()
const lost = spyOn(policies, "settle").mockRejectedValueOnce(Error("interrupted"))
try { assert.equal((await executePolicy(sample(crash))).status, "uncertain") }
finally { lost.mockRestore() }
const revision = store.documentRevision("project", project)
await startAdminRecovery()
assert.equal(history(crash).at(-1)?.result, "verified")
assert.equal(store.documentRevision("project", project), revision)

reset()
const unknown = await active()
const verify = spyOn(writer, "verify").mockReturnValueOnce(false)
try { assert.equal((await executePolicy(sample(unknown))).status, "uncertain") }
finally { verify.mockRestore() }
await startAdminRecovery()
assert.equal(saved().models.party, target)
assert.equal(policies.recover(c, unknown.id)[0]?.result, "uncertain")
assert.equal(policies.inspect(c, unknown.id)[0]!.remaining.changes, 1)
listing.mockRestore()
clock.mockRestore()
console.log("Policy execution: scoped evidence, live stops, single dispatch, private recovery and conflict-safe undo")
