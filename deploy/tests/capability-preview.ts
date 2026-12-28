import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { spyOn } from "bun:test"
import { capabilityFixture } from "../capability-fixture.ts"
import { BALANCED } from "../../src/model-sets.ts"
import type { ModelList } from "../../src/model-list.ts"
import { splitModel } from "../../src/model-words.ts"

// Check the feature before the fixture loads its server-side authorization dependencies.
assert.ok(existsSync(new URL("../../src/capabilities/preview.ts", import.meta.url)),
  "Ichor must provide a read-only entry point for previewing and comparing multiple changes.")
const fixture = await capabilityFixture()
const { store, owner, member, context: resolve, search, explain, inspect } = fixture
const { kinds } = await import("../../src/schema.ts")
const hearing = await import("../../src/hearing.ts")
const gateway = await import("../../src/skill-gateway.ts")
const t3 = await import("../../src/t3.ts")
const engine = await import("../../src/quests.ts")
const { limited } = await import("../../src/models.ts")
const now = Date.now()
const astra = "codex/gpt-6.3-astra:medium", backup = "codex/gpt-6.3-neon:medium"
const project = store.save("project", { ...fixture.project, models: { ...BALANCED }, allowed: { party: [backup] } })
const server = store.save("server", { id: "gamma", on: true, ssh: null,
  load: { at: now, online: true, cores: 8, freeGb: 24, totalGb: 32, load1: 0, diskGb: 100 } })
const quest = store.save("quest", { ...fixture.quest, own: { party: backup } })
const catalog: ModelList = {
  at: now, servers: [{ id: server.id, at: now, goodAt: now, ok: true, more: 0 }],
  models: [project.models.party, astra, backup].map(route => {
    const { key } = splitModel(route)
    return { key, name: key, maker: "Fixture", levels: ["medium"], star: false,
      servers: [{ id: server.id, listed: true, can: true, levels: ["medium"] }] }
  }),
}
const listings = await import("../../src/catalog.ts")
spyOn(listings, "modelList").mockReturnValue(catalog)
limited.set(splitModel(astra).key, now + 60_000)
const scope = { project: project.id, audience: "private" } as const
const context = resolve(owner, scope)
const memberContext = resolve(member, scope)
const override = resolve(owner, { ...scope, quest: quest.id })
const capture = () => structuredClone({ context, documents: kinds.map(kind => store.all(kind)),
  sessions: fixture.sessions.entries(), limited: [...limited], catalog })
const before = capture()
let writes = 0
store.listen(() => writes++)
function unexpected(): never { throw new Error("Unexpected side effect in a preview") }
const spies = [
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(unexpected, { preconnect: unexpected })),
  spyOn(hearing, "probeModel").mockImplementation(unexpected),
  spyOn(gateway, "checkGateway").mockImplementation(unexpected),
  spyOn(t3, "start").mockImplementation(unexpected),
  spyOn(t3, "send").mockImplementation(unexpected),
  spyOn(engine, "wakeQuest").mockImplementation(unexpected),
  spyOn(store, "saveQuiet").mockImplementation(unexpected),
]
const { preview, compare } = await import("../../src/capabilities/preview.ts")
const fallback = "setting.god.models.fallback", party = "setting.god.models.party"
const ask = { id: fallback, value: "ask" }, auto = { id: fallback, value: "auto" }
const route = { id: party, value: astra }
const gatewayId = "order.skills.gateway"
assert.equal(explain(context, gatewayId)?.risk, "read")
const withProbe = preview(context, [ask, { id: gatewayId, value: null }])
assert.deepEqual(withProbe.blocked.map(item => item.id), [gatewayId])
assert.equal(withProbe.eligible, false)
// A ticket correlates the UI's retry report. It cannot authorize a retry or
// turn the read-only order into a change alongside an allowed setting.
const reportId = "order.quest.retryPreview"
const ticket = "private-retry-ticket"
const retry = preview(override, [ask, { id: reportId, target: quest.id, value: { what: "again", ticket } }])
assert.deepEqual(retry.blocked.map(item => item.id), [reportId])
assert.equal(retry.eligible, false)
assert.ok(!JSON.stringify(retry).includes(ticket))
const wait = { name: "Wait for me", changes: [route, ask] }
const switchModel = { name: "Use backup", changes: [auto, route] }
const proposals = [wait, switchModel]
const hit = search(context, "ask before switching models").find(item => item.id === fallback)
assert.ok(hit?.canChange)
assert.equal(explain(context, hit.id)?.choices.find(c => c.label === "Ask me")?.value, "ask")
assert.equal(inspect(context, hit.id)?.effective, "auto")
assert.equal(inspect(context, party)?.current, project.models.party)

const result = compare(context, proposals)
const [waiting, switching] = result.alternatives
assert.ok(waiting?.ok && switching?.ok, JSON.stringify(result))
for (const proposal of result.alternatives) {
  const change = proposal.items.find(item => item.id === party)!
  assert.equal(change.before.current, project.models.party)
  assert.equal(change.after.current, astra)
  assert.equal(change.after.effective, proposal.name === wait.name ? null : backup)
  assert.ok(change.after.evidence.some(line => line.includes("Usage limit")))
}
assert.ok(waiting.consequences.some(line => line.includes("Other changes")))
assert.equal(switching.items.find(i => i.id === fallback)?.noOp, true)
assert.deepEqual(result.differences.map(d => d.id).sort(), [fallback, party].sort())
assert.deepEqual(compare(context, proposals), result)
assert.deepEqual(compare(context, proposals.toReversed()).alternatives.toReversed(), result.alternatives)
assert.deepEqual(preview(context, wait.changes), preview(context, wait.changes))
assert.equal(preview(context, wait.changes.toReversed()).items.find(i => i.id === party)?.after.effective, null)
assert.equal(preview(override, wait.changes).items.find(i => i.id === party)?.after.effective, backup)
assert.equal(preview(context, [{ id: fallback, value: null }]).items[0]?.after.effective, "rule")
assert.equal(inspect(context, "setting.god.models.judge")?.current, project.models.judge)
for (const secret of [owner.session, fixture.canary, "Quarry"]) assert.ok(!JSON.stringify(result).includes(secret))

for (const proposal of [
  [ask, auto], [ask, { ...ask, target: project.id }], [ask, { ...route, value: "bad route" }],
  [ask, { ...route, target: "foreign" }], [{ id: "order.project", value: { fallback: "ask" } }],
  [{ id: "setting.god.models.sets", value: "balanced" }, route],
  [{ id: "order.project.allowed.party", value: Array(21).fill(astra) }],
  [{ id: "setting.god.live.push", value: "alone" }], [{ id: "made.up", value: true }],
]) {
  const rejected = preview(context, proposal)
  assert.ok(rejected.blocked.length && !rejected.ok && !rejected.eligible, JSON.stringify(proposal))
}
const placement = [
  { id: "setting.god.servers.rule", value: "only" },
  { id: "setting.god.servers.servers", value: [server.id] },
]
const placed = preview(context, placement)
assert.equal(placed.blocked.length, 0, JSON.stringify(placed))
assert.ok(placed.unknown.length && !placed.eligible, "Load alone cannot prove reservations or eligibility")
const disabled = preview(context, [...placement, { id: "setting.ichor.servers.use", target: server.id, value: false }])
assert.ok(disabled.blocked.some(item => item.conflicts.some(reason => reason.includes("No owned worker"))))
assert.equal(disabled.eligible, false)
const mixed = preview(memberContext, [ask, { id: "setting.god.general.branch", value: "other" }])
assert.equal(mixed.blocked.length, 1)
assert.equal(mixed.blocked[0]?.before.current, undefined)
assert.equal(mixed.eligible, false)
assert.ok(preview({ ...context }, [ask]).blocked.length)
const unknown = preview(context, [{ ...route, value: "codex/unlisted" }])
assert.ok(unknown.unknown.length && !unknown.eligible)
for (const input of [
  [], null, [null], Array(33).fill(ask), [{ ...ask, order: "project" }], [{ ...ask, scope: "away" }],
  [{ ...ask, value: { constructor: {} } }], [{ ...ask, value: JSON.parse('{"nested":{"__proto__":1}}') }],
  [{ ...ask, value: NaN }], [{ ...ask, value: "x".repeat(8193) }], [{ id: party }], Array(2),
]) assert.throws(() => preview(context, input), TypeError)
for (const input of [[wait], [wait, wait], Array(9).fill(wait), [wait, { ...switchModel, raw: true }]])
  assert.throws(() => compare(context, input), TypeError)
assert.deepEqual(capture(), before)
assert.equal(writes, 0)
for (const spy of spies) assert.equal(spy.mock.calls.length, 0)
console.log("The limited Party route waits under Ask me and selects the allowed backup under Automatic. The store, Angel and side-effect counters stayed unchanged.")
