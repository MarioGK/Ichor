import assert from "node:assert/strict"
import { capabilityFixture } from "../capability-fixture.ts"
import type { Seen } from "../../src/web/settings/tab.ts"

const question = "Can you ask me before switching models?"
// Before the server reader existed, Settings was the available search surface.
// Check the same member intent there before loading the new server fixture.
if (!await Bun.file(new URL("../../src/capabilities/read.ts", import.meta.url)).exists()) {
  const { find } = await import("../../src/web/settings/find.ts")
  const { tabs } = await import("../../src/web/settings/tabs.ts")
  const models = tabs.filter(t => t.place === "god" && t.id === "models")
  const first = (query: string) => find(models, query, { role: "member" } as Seen)[0]?.item?.id
  assert.equal(first("fallback"), "fallback")
  assert.equal(first(question), "fallback", "Member search must find model fallback from the request to ask before switching.")
}

const f = await capabilityFixture()
const { context, search, explain, inspect, owner, manager, member, guest, store, project, quest } = f
const here = { project: project.id, audience: "private" } as const
const root = context(owner, here), captain = context(manager, here), mate = context(member, here)
const shared = context(owner, { ...here, audience: "shared" })
const dock = context(manager, { ...here, project: "dock" })
const fallback = "setting.god.models.fallback", invite = "setting.god.people.add", personal = "setting.ichor.you.enter"
const before = JSON.stringify([store.all("project"), store.all("quest"), store.all("server"), store.all("user")])
assert.equal(search(mate, question)[0]?.id, fallback)
assert.deepEqual(search(mate, question), search(mate, question))
assert.equal(explain(mate, fallback)?.link, "#w/harbor/setup/models/fallback")
assert.ok(explain(mate, fallback)?.choices.some(x => x.value === "ask"))
assert.ok(explain(mate, fallback)?.consequences.length)
assert.equal(inspect(mate, fallback)?.current, "auto")
assert.equal(inspect(shared, fallback)?.current, "auto")
assert.equal(inspect(mate, fallback, "foreign"), undefined)
assert.equal(inspect(mate, fallback, "missing"), undefined)
assert.equal(inspect(root, fallback, "dock"), undefined)

const workers = search(mate, "Why are workers unavailable?")
assert.equal(workers[0]?.id, "control.fleet.capacity")
const capacity = inspect(mate, workers[0]!.id, "worker")
assert.match(JSON.stringify(capacity?.effective), /offline/)
assert.ok(capacity?.unknown)
assert.ok((capacity?.ageMs ?? 0) >= 1000)
assert.equal(capacity?.canChange, false)
assert.equal(inspect(mate, workers[0]!.id, "hidden-worker"), undefined)
assert.equal(inspect(mate, workers[0]!.id, "missing"), undefined)
assert.ok(explain(captain, invite))
assert.equal(explain(dock, invite), undefined)
assert.equal(explain(mate, invite), undefined)
assert.deepEqual(search(mate, invite), search(mate, "setting.god.people.missing"))
assert.equal(explain(shared, invite), undefined)
assert.ok(inspect(mate, personal)?.unknown)
assert.ok(explain(context(guest, { audience: "private" }), personal))
assert.equal(inspect(mate, personal, manager.id), undefined)
assert.equal(inspect(shared, personal), undefined)
assert.equal(explain(shared, "setting.ichor.rent.on"), undefined)
const gateway = "order.skills.gateway"
assert.equal(search(root, "Check MCP")[0]?.id, gateway)
const report = inspect(root, gateway)
assert.equal(report?.link, "#skills")
assert.equal(report?.canChange, false)
assert.ok(report?.unknown)
for (const c of [shared, captain, mate]) {
  assert.ok(!search(c, "Check MCP").some(hit => hit.id === gateway))
  assert.equal(inspect(c, gateway), undefined)
}
assert.ok(search(shared, "notification").every(x => x.scope !== "device" && x.scope !== "personal"))
for (const input of ["", " ", "\0", "a".repeat(257), {}, 42, null]) assert.deepEqual(search(root, input as string), [])
for (const me of [undefined, { ...member, trying: true as const }, { ...member, owner: true },
  { ...owner, id: member.id }, { ...member, session: "forged" }, guest]) {
  assert.throws(() => context(me!, here), /Control unavailable/)
}
assert.throws(() => context(member, { ...here, quest: "q1" }), /Control unavailable/)
assert.throws(() => context(owner, { ...here, quest: "q1" }), /Control unavailable/)
assert.throws(() => context(member, { ...here, project: "foreign" }), /Control unavailable/)
const own = context(member, { audience: "private", quest: quest.id })
assert.equal(own.project?.id, project.id)
assert.equal(inspect(own, "move.stop", "q1"), undefined)
assert.ok(explain(mate, "move.stop", quest.id))
assert.equal(explain(captain, "move.stop", quest.id), undefined)
assert.equal(inspect({ ...mate, me: owner }, fallback), undefined)
assert.deepEqual(search({ ...root }, question), [])
const { registry } = await import("../../src/capabilities/registry.ts")
const entry = registry.find(e => e.id === fallback)!
assert.ok(f.authorized(mate, entry, undefined, "preview"))
assert.ok(!f.authorized(mate, entry, "foreign", "preview"))
for (const c of [mate, shared, captain, root, own]) {
  const results = registry.map(e => inspect(c, e.id))
  const json = JSON.stringify(results)
  for (const secret of [f.canary, "Quarry", "hidden-worker", "10.0.0.1", "@example.invalid", c.me.session]) assert.ok(!json.includes(secret))
  if (c === mate || c === shared) {
    assert.ok(!json.includes(invite))
    assert.ok(!search(c, "invite").some(hit => hit.id === invite))
  }
}
assert.equal(JSON.stringify([store.all("project"), store.all("quest"), store.all("server"), store.all("user")]), before)
console.log("Authorized fallback, offline worker evidence, private controls, scoped links and unchanged documents.")

const watch = "order.quest.watch"
assert.equal(inspect(captain, watch, quest.id)?.effective, "review in Ichor")
assert.equal(inspect(mate, watch, quest.id)?.canChange, false)
assert.equal(inspect(dock, watch, quest.id), undefined)

// A stopped quest can be retried by its requester. Project ownership alone is insufficient.
const retry = "order.quest.retryPreview"
const stopped = store.save("quest", { ...quest, state: "stopped" })
assert.equal(search(own, retry)[0]?.id, retry)
const result = inspect(mate, retry, stopped.id)
assert.equal(result?.effective, "view")
assert.equal(result?.link, "#w/harbor/quest/h1")
assert.equal(result?.canChange, false)
assert.ok(!JSON.stringify(result).includes(f.canary))
assert.equal(inspect(mate, retry, "q1"), undefined)
assert.equal(explain(captain, retry, stopped.id), undefined)
assert.equal(store.get("quest", stopped.id), stopped)
const captured = context(member, { ...here, quest: stopped.id })
store.save("quest", { ...stopped, round: stopped.round + 1 })
assert.equal(registry.find(e => e.id === retry)!.adapter.inspect(captured).freshness, "stale")

store.save("project", { ...project, fallback: "ask" })
assert.equal(inspect(mate, fallback)?.current, "ask")
store.savePeople(project.id, [manager.id], [], [])
assert.equal(explain(captain, invite), undefined)
assert.ok(explain(captain, fallback))
assert.deepEqual(search(mate, question), [])
assert.equal(inspect(mate, watch, quest.id), undefined)
assert.equal(inspect(own, fallback), undefined)
assert.deepEqual(search(own, retry), [])
assert.equal(f.authorized(mate, entry, undefined, "preview"), false)
store.save("user", { ...store.get("user", owner.id)!, role: "guest" })
assert.equal(inspect(root, fallback), undefined)
f.sessions.del(manager.session)
assert.deepEqual(search(captain, question), [])
assert.equal(explain(dock, fallback), undefined)
console.log("Live edits, revoked membership, demotion, forged identities and expired sessions checked.")
