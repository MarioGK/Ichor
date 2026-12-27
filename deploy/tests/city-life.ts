import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mergePlaces, proposePlaces } from "../../src/city-places.ts"
import type { Quest, Question } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"
import { leaders, NOW, project } from "../made-up.ts"

const day = 86_400_000
const make = (n: number, title: string, more: Partial<Quest> = {}): Quest => ({
  id: `work-${n}`, project: project.id, n, title, goal: "", at: NOW - 100, round: 1, state: "posted", ...more,
})
const a = make(1, "Fix invoice totals")
// Exercise the reservation API present on both revisions before loading the new module.
const savedCity = { key: "billing", name: "Billing", founder: `quest:${a.id}`, at: a.at }
const place = { billing: { slot: 0, founder: savedCity.founder } }
assert.deepEqual(mergePlaces(project, [], place, [{ ...a, city: savedCity }]), place,
  "A quest with a saved city must be able to reserve its place without a Leader")

const { assignCity, cityIdleAt, cityLife } = await import("../../src/city-life.ts")
const b = make(2, "Refund checkout payments")
const c = make(3, "Search indexing")
const general = { ...leaders[0]!, field: " General " }
const specialist = { ...leaders[1]!, field: "  Search   Indexing " }
const crew = [general, specialist]
assert.deepEqual(cityLife(project, [], crew, specialist.at).cities, [])
const pending = { ...a, hero: general.id }
const foreign = { ...a, project: "other", id: "other-work" }
const simultaneous = [pending, b, c, foreign]
const snapshot = structuredClone(simultaneous)
const life = cityLife(project, simultaneous, crew, NOW)
assert.deepEqual(life, cityLife(project, [...simultaneous].reverse(), [...crew].reverse(), NOW))
assert.deepEqual(simultaneous, snapshot)
assert.equal(life.cities.length, 2)
const billing = life.cities.find(x => x.key === "billing")!
assert.deepEqual(billing.quests, [pending, b])
assert.deepEqual(billing.leaders, [general.id])
assert.equal(life.cities.find(x => x.key === "search indexing")!.founder, specialist.id)
assert.equal(life.nextExpiry, undefined)
assert.equal(cityLife(project, [make(4, "Orchard pruning"), make(5, "Orchard harvest")], [], NOW).cities.length, 1)
assert.equal(cityLife(project, [a, c], [general], NOW).cities.length, 2)
assert.deepEqual(cityLife(project, [foreign], [{ ...specialist, project: "other" }], NOW).cities, [])

const proposal = { billing: { slot: 0, founder: billing.founder } }
assert.deepEqual(proposePlaces(project, proposal, crew, simultaneous), proposal)
assert.deepEqual(mergePlaces(project, crew, proposal, simultaneous), proposal)
assert.deepEqual(mergePlaces(project, crew, proposal, [foreign]), {})
assert.equal(proposePlaces(project, proposal, crew, [foreign]), undefined)
assert.deepEqual(mergePlaces(project, crew, { invented: proposal.billing }, simultaneous), {})
assert.deepEqual(mergePlaces(project, crew, { billing: { slot: 1, founder: general.id } }, simultaneous), {})
const reserved = { ...project, places: proposal }
assert.strictEqual(mergePlaces(reserved, crew, { billing: { ...proposal.billing, slot: 9 } }, simultaneous), proposal)

const at = (quests: Quest[], now: number) => cityLife(project, quests, [], now)
const done = { ...a, state: "delivered" as const, ended: NOW }
const stopped = { ...b, state: "stopped" as const, events: [{ what: "stopped" as const, at: NOW + 50 }] }
const idle = [done, stopped]
assert.deepEqual(at(idle, NOW + day + 49).cities[0]!.quests, [done])
assert.equal(at(idle, NOW + day + 49).cities[0]!.visible, true)
assert.equal(at(idle, NOW + day + 49).nextExpiry, NOW + day + 50)
assert.equal(at(idle, NOW + day + 50).cities[0]!.visible, false)
assert.equal(at(idle, NOW + day + 50).nextExpiry, undefined)
assert.equal(at([...idle, { ...c, state: "delivered", ended: NOW + 25 }], NOW + 100).nextExpiry, NOW + day + 25)
const question: Question = { id: "ask", n: 1, who: "leader", server: "local", thread: "thread", at: NOW,
  parts: [], about: "other", kind: "asked", state: "open" }
for (const state of ["posted", "planning", "asking", "working", "judging", "pushing", "push?", "going", "paused", "stuck"] as const) {
  const active = at([done, { ...b, state, after: [1], behind: [1] }], NOW + 10 * day)
  assert.equal(active.cities[0]!.visible, true, state)
  assert.equal(active.nextExpiry, undefined, state)
}
for (const q of [done, stopped]) {
  assert.equal(at([{ ...q, questions: [question] }], NOW + 3 * day).cities[0]!.visible, true)
  assert.equal(at([{ ...q, undo: { state: "asks", at: NOW } }], NOW + 3 * day).nextExpiry, undefined)
}
const late = NOW + 2 * day
assert.equal(cityIdleAt({ ...done, questions: [question] }, done, late), late)
// A generic title leaves only the goal to identify the original outpost after a reload.
const pruning = make(10, "Fix bug", { goal: "Orchard pruning" })
const original = assignCity(project, pruning, [], [])
const retired = { ...pruning, city: original, state: "delivered" as const, ended: NOW }
assert.equal(at([retired], late).cities[0]!.visible, false)
const repeat = make(11, "Fix bug", { goal: pruning.goal, at: late })
assert.deepEqual(assignCity(project, repeat, [retired], []), original)
assert.deepEqual(at([retired, repeat], late).cities.map(c => [c.key, c.visible, c.quests.length]), [[original.key, true, 2]])
assert.notEqual(assignCity(project, { ...repeat, goal: "Aquarium lighting" }, [retired], []).key, original.key)
for (const started of [NOW + day - 1, late]) {
  const revived = make(6, "Payment refunds", { at: started })
  const active = at([done, revived], started)
  assert.equal(active.cities[0]!.founder, billing.founder)
  assert.equal(active.cities[0]!.visible, true)
  assert.equal(active.nextExpiry, undefined)
  assert.equal(at([done, { ...revived, state: "delivered", ended: started + 1 }], started + 1).nextExpiry, started + 1 + day)
}

// A fresh process must read the stored documents, without any module cache or browser memory.
const phase = process.argv[2]
if (!phase) {
  const home = mkdtempSync(join(tmpdir(), "ichor-city-life-"))
  const ts = fakeTs()
  try {
    for (const name of ["save", "reopen"]) {
      const child = Bun.spawn([process.execPath, import.meta.path, name], {
        stdout: "inherit", stderr: "inherit", env: { ...process.env, ...ts.env, HOME: home, ICHOR_HOME: home },
      })
      assert.equal(await child.exited, 0, name)
    }
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
  console.log("City assignment, reservations, decisions, 86399999/86400000 ms, revival and durable reopen passed")
  process.exit(0)
}

assert.ok(phase === "save" || phase === "reopen")
assert.match(process.env.TS_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/)
assert.equal(process.env.TS_KEY, "fake-ts-key")
delete process.env.TS_KEY_FILE
const { all, get, openStore, save, settled } = await import("../../src/store.ts")
await openStore()
const homeCity = { key: billing.key, name: billing.name, founder: billing.founder, at: billing.founderAt }
if (phase === "save") {
  save("project", { ...project, members: ["member"] })
  save("leader", general)
  const first = save("quest", pending)
  assert.deepEqual(first.city, homeCity)
  const orchard = save("quest", make(9, "Orchard pruning"))
  assert.deepEqual(save("quest", make(8, "Orchard harvest")).city, orchard.city)
  save("leader", { ...general, field: "Security" })
  const planned = save("quest", { ...first, state: "planning", plan: { summary: "Security", tests: [], risks: [], assumed: [] } })
  assert.deepEqual(planned.city, homeCity)
  const ended = save("quest", { ...planned, state: "stopped", ended: NOW })
  assert.ok(ended.outcomeId)
  const stale = save("quest", { ...pending, state: "stopped", ended: late, cityIdleAt: late, title: "Changed" })
  assert.equal(stale.outcomeId, ended.outcomeId)
  assert.deepEqual(stale.city, homeCity)
  assert.equal(stale.cityIdleAt, NOW)
  const resumed = save("quest", { ...stale, state: "working", ended: undefined })
  assert.equal(resumed.cityIdleAt, undefined)
  assert.equal(resumed.outcomeId, undefined)
  const again = save("quest", { ...resumed, state: "stopped", ended: late })
  assert.notEqual(again.outcomeId, ended.outcomeId)
  assert.equal(again.cityIdleAt, late)
  const { orders } = await import("../../src/orders/places.ts")
  orders.places({ project: project.id, places: { ...proposal, fake: proposal.billing } })
  await settled()
} else {
  const stored = get("project", project.id)!
  assert.deepEqual(stored.places, proposal)
  assert.deepEqual(stored.members, ["member"])
  assert.equal(get("leader", general.id)!.xp, general.xp)
  const q = get("quest", a.id)!
  assert.deepEqual(q.city, homeCity)
  assert.equal(q.cityIdleAt, late)
  assert.ok(q.outcomeId)
  const read = (time: number) => cityLife(stored, all("quest"), all("leader"), time).cities.find(x => x.key === billing.key)!
  assert.equal(read(late + day - 1).visible, true)
  assert.equal(read(late + day).visible, false)
  assert.deepEqual(save("quest", { ...b, at: late + day }).city, homeCity)
  assert.equal(read(late + day).visible, true)
  assert.deepEqual(read(late + day).quests.map(x => x.id), [b.id])
  await settled()
}
process.exit(0)
