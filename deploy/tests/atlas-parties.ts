import assert from "node:assert/strict"
import { worldModel, worldLayout, type Box } from "../../src/web/atlas/cities.ts"
import { landmarkLayout } from "../../src/web/atlas/landmarks.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { counts } from "../../src/web/counts.ts"
import { madeUpWorld } from "../made-up-worlds.ts"
import { NOW } from "../made-up.ts"

function build(data: ReturnType<typeof madeUpWorld>, missing?: string) {
  const input = { ...data, messages: [], now: NOW }
  const scope = counts({ ...input, projects: [data.project] }).forProject(data.project.id)
  const model = atlasModel({ ...input, sending: [] })
  if (missing) delete model.byId[missing]
  return { world: worldModel({ ...input, scope, model }), scope, model }
}

const data = madeUpWorld({ cities: 3, quests: 32 })
data.quests.at(-1)!.state = "stopped"
const { world, scope, model } = build(data)
const parties = world.cities.flatMap(c => c.parties ?? (c.party ? [c.party] : []))
const eligible = data.quests.filter(q => q.hero && q.state !== "stopped" && q.state !== "delivered")
assert.deepEqual(parties.map(p => p.id).sort(), eligible.map(q => q.id).sort())
assert.ok(new Set(world.cities[0]!.parties.map(p => p.hero)).size > 1)
assert.ok(parties.some(p => p.workers.length))
assert.ok(parties.some(p => model.byId[p.id]?.state === "waiting"))
for (const city of world.cities) {
  assert.ok(city.parties.length > 1)
  const running = city.parties.find(p => scope.runningQuests.some(q => q.id === p.id))
  assert.equal(city.party, running ?? city.parties[0])
  for (const party of city.parties) {
    const q = eligible.find(q => q.id === party.id)!
    const leader = data.leaders.find(l => l.id === q.hero)!
    assert.ok(city.leaders.includes(leader.id))
    const detail = model.byId[q.id]
    assert.ok(detail?.kind === "quest")
    assert.deepEqual(party, {
      id: q.id, n: q.n, state: q.state, hero: leader.name, avatar: leader.avatar,
      status: detail.sub, needs: detail.needs, title: detail.title, progress: detail.glance.progress,
      workers: detail.state === "waiting" ? [] : detail.glance.now.filter(w => w.kind !== "ichor"),
    })
  }
}
const missing = parties[0]!.id
const partial = build(data, missing).world
assert.deepEqual(partial.cities.flatMap(c => c.parties), parties.filter(p => p.id !== missing))
assert.deepEqual(partial.cities.map(c => c.quests), world.cities.map(c => c.quests))
const finished = build({ ...data, quests: data.quests.filter(q => q.state === "delivered") }).world
for (const city of finished.cities) {
  assert.deepEqual(city.parties, [])
  assert.equal(city.party?.state, "delivered")
  assert.equal(city.party?.id, city.quests[0])
}

// Check quest coverage on the old single-party model before loading the new layout.
const { partyLayout } = await import("../../src/web/atlas/party-layout.ts")
const entries = world.cities.flatMap(c => c.parties.map(p => ({ id: p.id, cityId: c.id, checkpoint: p.progress })))
// Two live builds share Interface while an Angel checks a Quest page change.
const active = entries.filter(e => parties.find(p => p.id === e.id)!.workers.length > 0)
const concurrent = [
  ...active.filter(e => e.cityId === world.cities[0]!.id).slice(0, 2),
  ...active.filter(e => e.cityId === world.cities[1]!.id).slice(0, 1),
]
assert.equal(concurrent.length, 3)
for (const width of [360, 390, 1440]) {
  const layout = landmarkLayout(world, { width, height: 844 })
  const visible = partyLayout(layout, concurrent, new Map())
  for (const { id } of concurrent) {
    assert.equal(visible.get(id)?.overflow, false, `${id} needs its own map target at ${width}px`)
  }
  const placed = partyLayout(layout, entries, new Map())
  assert.deepEqual(placed, partyLayout(layout, [...entries].reverse(), new Map()))
  assert.deepEqual([...placed.keys()].sort(), entries.map(e => e.id).sort())
  assert.ok([...placed.values()].some(p => !p.overflow))
}

// Both roads have a known halfway point. Their anchors are only four pixels
// apart and the Citadel blocks both, even before adding more parties.
const base = landmarkLayout(world, { width: 1440, height: 844 })
const [first, second] = base.cities
assert.ok(first && second)
const layout = {
  ...base, fit: { x: 0, y: 0, z: .8 },
  roads: [
    { id: first.id, tone: base.roads[0]!.tone, d: "M 520 440 C 520 240 920 640 920 440" },
    { id: second.id, tone: base.roads[1]!.tone, d: "M 524 340 L 524 440 L 1024 440" },
  ],
}
const group = ["b", "c", "d", "e"].map((id, i) => ({ id, cityId: i < 2 ? first.id : second.id, checkpoint: .5 }))
const initial = partyLayout(layout, group, new Map())
assert.ok([...initial.values()].every(p => !p.overflow))
// A gate approach followed by two bends has the same halfway point as
// the single cubic above. Measuring just the first segment misses the Citadel.
const winding = {
  ...layout,
  roads: [{ ...layout.roads[0]!, d: "M 520 440 L 540 440 C 600 440 660 380 720 440 C 780 500 840 440 900 440 L 920 440" }],
}
const traveler = group.slice(0, 1)
assert.deepEqual(partyLayout(winding, traveler, new Map()), partyLayout(layout, traveler, new Map()),
  "the full winding road must reserve the same clear target at the Citadel")
const memory = new Map([...initial].map(([id, p]) => [id, p.slot]))
const added = [{ ...group[0]!, id: "a" }, ...group]
const updated = partyLayout(layout, added, memory)
for (const entry of group) assert.deepEqual(updated.get(entry.id), initial.get(entry.id))
const remaining = partyLayout(layout, group.slice(1), memory)
assert.equal(remaining.size, 3)
for (const entry of group.slice(1)) assert.deepEqual(remaining.get(entry.id), initial.get(entry.id))

const crowd = Array.from({ length: 150 }, (_, i) => ({ ...group[i % group.length]!, id: String(i) }))
const packed = partyLayout(layout, crowd, new Map())
assert.equal(packed.size, crowd.length)
assert.ok([...packed.values()].some(p => p.overflow))
const boxes: Box[] = [layout.citadel, ...layout.cities].flatMap(({ box, art }) =>
  [box, { ...art, x: box.x + art.x, y: box.y + art.y }])
const z = layout.fit.z
for (const { id, cityId } of crowd) {
  const p = packed.get(id)
  assert.ok(p)
  if (p.overflow) continue
  const x: number = (cityId === first.id ? 720 : 724) + p.dx - 40 / z
  const y = 440 + p.dy - 60 / z
  const w = 80 / z, h = 96 / z
  assert.ok(x >= 0 && y >= 0 && x + w <= layout.width && y + h <= layout.height)
  for (const b of boxes) assert.ok(x + w <= b.x || b.x + b.w <= x || y + h <= b.y || b.y + b.h <= y)
  boxes.push({ x, y, w, h })
}

const dense = build(madeUpWorld({ cities: 20, quests: 150 })).world
const grid = worldLayout(dense, { width: 360, height: 640 })
const all = dense.cities.flatMap(c => c.parties.map(p => ({ id: p.id, cityId: c.id, checkpoint: p.progress })))
const results = partyLayout(grid, all, new Map())
assert.deepEqual([...results.keys()].sort(), all.map(e => e.id).sort())
assert.ok([...results.values()].some(p => p.overflow))
console.log("Atlas parties retain quest details, road clearance, stable slots and crowded overflow.")
