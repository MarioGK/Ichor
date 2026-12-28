import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { PlanDraft } from "../../src/plan-draft.ts"

// The before checkout receives this test alone. Check coverage before loading the server fixture.
assert.ok(existsSync(new URL("../../src/capabilities/registry.ts", import.meta.url)),
  "Private plan review, Start and quest deadlines must have a capability registry.")
const { capabilityFixture } = await import("../capability-fixture.ts")
const { store, sessions, owner, member, manager, project, quest, context, inspect } = await capabilityFixture()
const { privateTable } = await import("../../src/private-store.ts")
const { registry, exclusions, sourceKey, buildRegistry } = await import("../../src/capabilities/registry.ts")
const { preview } = await import("../../src/capabilities/preview.ts")

function classified(key: string) {
  const matches = registry.filter(e => e.sources.some(source => sourceKey(source) === key))
  assert.equal(matches.length, 1, key)
  const entry = matches[0]!
  assert.equal(entry.risk, "protected")
  assert.equal(entry.adapter.intent.kind, "protected-ui")
  assert.equal(entry.policyEligible, false)
  assert.ok(!("execute" in entry.adapter))
  assert.throws(() => buildRegistry(registry.filter(e => e !== entry), exclusions, entry.sources), /unclassified source/)
  return entry
}
const review = classified("order.brainstorm:reviewed")
const start = classified("order.brainstorm:start")
const deadline = classified("order.quest.deadline")
assert.notEqual(start.id, review.id)
assert.equal(review.scope, "personal")
assert.equal(deadline.audience, "owner")
assert.equal(deadline.scope, "quest")

const here = { project: project.id, audience: "private" } as const
const author = context(member, here)
const shared = context(member, { ...here, audience: "shared" })
const plans = privateTable<PlanDraft & { ownerContext: boolean }>("planning")
const reservations = privateTable<Record<string, unknown>>("plan_launch")
const draft = {
  id: "draft", by: member.id, ownerContext: false, version: 4, updated: 1, projects: [project.id],
  turns: [{ text: "PRIVATE_WISH", reply: { phase: "review", text: "PRIVATE_REPLY", proof: "PRIVATE_CHECK",
    briefs: [{ project: project.id, title: "Pier", goal: "Build it", proof: "Walk it", after: [] }] } }],
} satisfies PlanDraft & { ownerContext: boolean }
plans.set(draft.id, draft)
function unchanged(check: () => void) {
  const snapshot = () => JSON.stringify([store.all("quest"), store.all("project"), store.all("message"), plans.entries(), reservations.entries(), sessions.entries()])
  const before = snapshot()
  let writes = 0
  const off = store.listen(() => { writes++ })
  try { check() } finally { off() }
  assert.equal(writes, 0)
  assert.equal(snapshot(), before)
}
unchanged(() => {
  const result = inspect(author, review.id, draft.id)
  assert.equal(result?.effective, "review in Ichor")
  assert.equal(result?.canChange, false)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/)
  for (const c of [context(owner, here), context(manager, here), shared])
    assert.equal(inspect(c, review.id, draft.id)?.current, undefined)
  const change = { id: review.id, target: draft.id, value: { version: draft.version } }
  assert.equal(preview(author, [change]).blocked.length, 1)
  assert.match(review.adapter.simulate(author, { ...change, value: { version: 3 } }).conflicts.join(), /draft changed/)
  const planning = { ...author, snapshot: { planFirst: true } }
  assert.equal(review.adapter.validate(planning, change).ok, false)
  assert.equal(start.adapter.inspect(planning, draft.id).effective, "review in Ichor")
  assert.equal(start.adapter.validate(planning, { ...change, id: start.id, value: true }).ok, false)
})
for (const patch of [{ busy: true }, { starting: true }, { quests: ["launched"] }, { turns: [] },
  { turns: [{ text: "", reply: { ...draft.turns[0]!.reply, question: "Still deciding?" } }] }]) {
  plans.set(draft.id, { ...draft, ...patch })
  assert.equal(inspect(author, review.id, draft.id)?.effective, "unavailable")
}
plans.set(draft.id, { ...draft, reviewedTurn: 0 })
unchanged(() => {
  assert.equal(inspect(author, review.id, draft.id)?.current, "acknowledged")
  assert.equal(start.adapter.inspect(author, draft.id).effective, "review in Ichor")
})
reservations.set(draft.id, { ids: ["reserved"] })
assert.equal(inspect(author, review.id, draft.id)?.effective, "unavailable")
reservations.del(draft.id)

const scope = { ...here, quest: quest.id }
const original = context(owner, scope)
const due = { at: Math.ceil(Date.now() / 60000) * 60000 + 86400000, zone: "UTC" }
assert.equal(inspect(original, deadline.id)?.current, null)
store.saveDeadline(quest.id, 0, due)
const current = context(owner, scope)
unchanged(() => {
  assert.equal(deadline.adapter.inspect(original).freshness, "stale")
  assert.deepEqual(inspect(current, deadline.id)?.current, due)
  assert.equal(inspect(current, deadline.id, "q1"), undefined)
  for (const c of [context(manager, scope), context(member, scope), context(owner, { ...scope, audience: "shared" })])
    assert.equal(inspect(c, deadline.id), undefined)
  const change = { id: deadline.id, target: quest.id, value: { expectedRev: 1, deadline: null } }
  assert.equal(preview(current, [change]).blocked.length, 1)
  function reason(value: unknown) {
    const item = deadline.adapter.simulate(current, { ...change, value })
    assert.equal(item.eligible, false)
    assert.deepEqual(item.before, item.after)
    return item.conflicts.join()
  }
  assert.match(reason(change.value), /current control/)
  assert.match(reason({ expectedRev: 1, deadline: due }), /current control/)
  assert.match(reason({ expectedRev: 0, deadline: null }), /deadline changed/)
  assert.match(reason({ expectedRev: 1, deadline: { ...due, at: 0 } }), /future/)
  assert.match(reason({ expectedRev: 1, deadline: { ...due, zone: "Invalid/Zone" } }), /time zone/)
})
store.saveDeadline(quest.id, 1, null)
assert.equal(inspect(current, deadline.id)?.current, null)
store.save("project", { ...project, archived: Date.now() })
assert.equal(inspect(current, deadline.id)?.current, undefined)
assert.equal(inspect(author, review.id, draft.id)?.current, undefined)
store.save("project", project)
const cleared = context(owner, scope)
sessions.del(owner.session)
assert.equal(deadline.adapter.inspect(cleared).current, undefined)
assert.equal(inspect(cleared, deadline.id), undefined)
console.log("Private review and Start stay separate. Owner deadline revisions, clearing, denial and read-only previews verified.")
