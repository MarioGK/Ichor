import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import type { PolicyTerms, PolicyView } from "../../src/policy-protocol.ts"
import { capabilityFixture } from "../capability-fixture.ts"

const f = await capabilityFixture()
const { createPolicyStore, validateTerms } = await import("../../src/policies/store.ts")
const project = f.project.id
const c = f.context(f.owner, { project, audience: "private" })
const quota = { kind: "partyQuotaExhausted", sustainedMs: 100 } as const
const ask = { id: "setting.god.models.fallback", target: project, value: "ask" }
const route = { id: "setting.god.models.party", value: "codex/next" }
const fallback: PolicyTerms = { project, actions: [ask], conditions: [quota], recoveryMs: 300,
  cooldownMs: 200, durationMs: 500_000, budget: { changes: 2, usdCents: 0 }, maxActions: 3 }
const legacy: PolicyTerms = { project, actions: [route, { ...route, value: "codex/other" }],
  conditions: [quota, { kind: "replacementAvailable" }], cooldownMs: 70_000, durationMs: 500_000,
  budget: { changes: 2, usdCents: 0 }, maxActions: 2 }
assert.deepEqual(validateTerms(fallback, project), fallback)
assert.deepEqual(validateTerms(legacy, project), legacy)
for (const patch of [
  { actions: [ask, route] }, { actions: [ask, ask] }, { actions: [route] }, { conditions: legacy.conditions },
  { conditions: [{ ...quota, disabled: false }] }, { project: "dock" }, { enabled: true },
  { budget: { changes: 1, usdCents: 1 } }, { maxActions: null }, { actions: [{ ...ask, target: "dock" }] },
  ...[null, false, "auto", "rule", "ASK", "codex/next"].map(value => ({ actions: [{ ...ask, value }] })),
  ...[0, -1, null, false, 1.2, 366 * 86_400_000].map(recoveryMs => ({ recoveryMs })),
]) assert.throws(() => validateTerms({ ...fallback, ...patch }, project))
assert.throws(() => validateTerms({ ...legacy, actions: [route, ask] }, project))
assert.throws(() => validateTerms({ ...legacy, actions: [route, route] }, project))

const { observeEpisode, assertEpisode, policyRecoveryMs } = await import("../../src/policies/episodes.ts")
assert.equal(policyRecoveryMs(legacy), 70_000)
assert.equal(policyRecoveryMs(fallback), 300)
let now = Date.now()
const clock = spyOn(Date, "now").mockImplementation(() => now)
const store = createPolicyStore(() => now)
const ref = ({ id, revision }: PolicyView) => ({ project, id, revision, requestId: crypto.randomUUID() })
const review = (v: PolicyView) => store.review(c, { ...ref(v), action: "review" })
const draft = (terms: PolicyTerms) => store.draft(c, { project, requestId: crypto.randomUUID(), action: "draft", terms })
const authorize = (v: PolicyView) => store.authorize(c, { ...ref(v), action: "authorize", reviewId: v.review!.id })
const a = await review(await draft(fallback)), b = await review(await draft(legacy))
await assert.rejects(store.authorize({ ...c, me: { ...c.me, id: "other" } },
  { ...ref(a), action: "authorize", reviewId: a.review!.id }))
const race = await Promise.allSettled([authorize(a), authorize(b)])
assert.equal(race.filter(r => r.status === "fulfilled").length, 1)
const winners = store.inspect(c).filter(v => v.status === "active")
assert.equal(winners.length, 1)
const winner = winners[0]!
await assert.rejects(authorize(winner.id === a.id ? b : a))
const paused = await store.pause(c, { ...ref(winner), action: "pause" })
await assert.rejects(authorize(winner))
const active = await authorize(winner.id === a.id ? await review(paused) : a)
const model = f.project.models.party
const observe = (exhausted: boolean, source = model) => observeEpisode(project, source, exhausted, now, 300)
const id = await observe(true)
assert.ok(id)
assertEpisode(project, id)
assert.throws(() => assertEpisode("dock", id))
const input = (v: PolicyView, occurrenceId: string) => ({
  policyId: v.id, revision: v.revision, occurrenceId, change: ask, cost: { changes: 1, usdCents: 0 } as const,
  evidence: { model, observedAt: now, exhaustedSince: now - 100 },
})
const request = input(active, id)
await assert.rejects(store.reserve(c, { ...request, evidence: { ...request.evidence, replacement: route.value } }))
await assert.rejects(store.reserve(c, { ...request, change: { ...ask, value: "auto" } }))
const held = await store.reserve(c, request)
now += 400
assert.equal(await observe(true, "codex/manual"), id)
await assert.rejects(store.reserve(c, input(active, "different")))
await store.settle(c, held, { result: "uncertain" })
await assert.rejects(store.reserve(c, input(active, "different")))
await store.settle(c, held, { result: "verified", operationId: "receipt" })
const edited = await store.edit(c, { ...ref(active), action: "edit", terms: { ...fallback, maxActions: 4 } })
const resumed = await authorize(await review(edited))
assert.equal(resumed.remaining.changes, 1)
assert.equal(resumed.history.find(h => h.action === "reserve")?.change?.value, "ask")
now++
assert.equal(await observe(true), id)
await assert.rejects(store.reserve(c, input(resumed, id)))
await assert.rejects(store.reserve(c, input(resumed, "invented")))
now++
await observe(false)
assert.throws(() => assertEpisode(project, id))
now += 299
assert.equal(await observe(true), id)
now++
await observe(false)
now += 60_001
await observe(false)
now++
assert.equal(await observe(true), id, "a gap cannot establish recovery")
assert.equal(await observeEpisode(project, model, false, now - 60_001, 300), undefined)
assert.throws(() => assertEpisode(project, id))
now++
await observe(false)
now += 300
await observe(false)
now++
const next = await observe(true)
assert.ok(next && next !== id)
assert.throws(() => assertEpisode(project, id))
const final = await store.reserve(c, input(resumed, next))
await store.settle(c, final, { result: "verified", operationId: "second" })
now += 400
const restarted = createPolicyStore(() => now)
assert.equal(restarted.inspect(c, resumed.id)[0]!.remaining.changes, 0)
await observe(false)
now += 300
await observe(false)
now++
const third = await observe(true)
assert.ok(third && third !== next)
assertEpisode(project, third)
await assert.rejects(restarted.reserve(c, input(resumed, third)))
const disabled = await store.edit(c, { ...ref(resumed), action: "edit",
  terms: { ...fallback, budget: { changes: 0, usdCents: 0 } } })
const zero = await authorize(await review(disabled))
await assert.rejects(store.reserve(c, input(zero, third)))
clock.mockRestore()
console.log("Exact Party and Ask me grants, competing reviews, recovery continuity, replay and retained charges passed")
