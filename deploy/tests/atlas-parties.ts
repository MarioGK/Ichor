import assert from "node:assert/strict"
import { CONTROLS_H, worldModel, worldLayout, type Box, type WorldLayout } from "../../src/web/atlas/cities.ts"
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
const mixed = data.quests.filter(q => q.id === missing || q.state === "delivered")
const pending = build({ ...data, quests: mixed }, missing).world.cities.find(c => c.quests.includes(missing))
assert.ok(pending && pending.delivered > 0)
assert.equal(pending.party, undefined, "Missing details for unfinished work must not bring back an older delivery")
const finished = build({ ...data, quests: data.quests.filter(q => q.state === "delivered") }).world
for (const city of finished.cities) {
  assert.deepEqual(city.parties, [])
  assert.equal(city.party?.state, "delivered")
  assert.equal(city.party?.id, city.quests[0])
}

// Check quest coverage on the old single-party model before loading the new layout.
const { cathedralLayout } = await import("../../src/web/atlas/cathedral.tsx")
const { roadNetwork, roadPoints } = await import("../../src/web/atlas/road-geometry.ts")
const { skyline } = await import("../../src/web/atlas/sky.ts")
const { territory } = await import("../../src/web/atlas/territory.ts")
const { landmarkLayout } = await import("../../src/web/atlas/landmarks.ts")
const { partyLayout } = await import("../../src/web/atlas/party-layout.ts")
const entries = world.cities.flatMap(c => c.parties.map(p => ({ id: p.id, cityId: c.id, checkpoint: p.progress })))
// Two live builds share Interface while an Angel checks a Quest page change.
const active = entries.filter(e => parties.find(p => p.id === e.id)!.workers.length > 0)
const concurrent = [
  ...active.filter(e => e.cityId === world.cities[0]!.id).slice(0, 2),
  ...active.filter(e => e.cityId === world.cities[1]!.id).slice(0, 1),
]
assert.equal(concurrent.length, 3)
// Project each foot onto its own road independently of the layout search.
// Check both perpendicular error and arc length at the CSS percentage.
function verify(layout: WorldLayout, items: typeof entries) {
  const placed = partyLayout(layout, items, new Map())
  assert.deepEqual(placed, partyLayout(layout, [...items].reverse(), new Map()))
  assert.deepEqual([...placed.keys()].sort(), items.map(e => e.id).sort())
  const boxes: Box[] = [layout.citadel, ...layout.cities, cathedralLayout(layout)].flatMap(({ box, art }) =>
    [box, { ...art, x: box.x + art.x, y: box.y + art.y }])
  const z = layout.fit.z
  const ground = layout.citadel.art.y < 0 ? skyline(layout.width, layout.height + CONTROLS_H).ground : 0
  for (const { id, cityId } of items) {
    const p = placed.get(id)!
    if (p.overflow) {
      assert.equal(p.slot, -1)
      continue
    }
    const path = roadPoints(layout.roads.find(r => r.id === cityId)!.d)
    let length = 0, nearest = Infinity, along = 0
    for (let i = 1; i < path.length; i++) {
      const a = path[i-1]!, b = path[i]!
      const dx = b.x - a.x, dy = b.y - a.y, size = Math.hypot(dx, dy)
      if (!size) continue
      const t = Math.max(0, Math.min(1, ((p.x-a.x)*dx + (p.y-a.y)*dy) / (size*size)))
      const gap = Math.hypot(p.x-a.x-t*dx, p.y-a.y-t*dy)
      if (gap < nearest) {
        nearest = gap
        along = length + t*size
      }
      length += size
    }
    assert.ok(nearest * z < .01, id + " left its road")
    assert.ok(Math.abs(along - length*p.slot/100) * z < .01, id + " has a different CSS distance")
    assert.ok(p.y >= ground, id + " above the horizon")
    const x = p.x - 40/z, y = p.y - 56/z, w = 80/z, h = 78/z
    assert.ok(x >= 0 && y >= 0 && x+w <= layout.width && y+h <= layout.height)
    for (const b of boxes) assert.ok(x+w <= b.x || b.x+b.w <= x || y+h <= b.y || b.y+b.h <= y, id + " overlaps a target")
    boxes.push({ x, y, w, h })
  }
  return placed
}

// A single northern city leaves open ground below its label. Its working
// party must have room to advance there, even before expanding the map.
for (const width of [360, 390]) {
  const city = { ...world.cities[0]!, slot: 0, name: "Pages", running: 1, needs: 0, waiting: 0, eta: undefined }
  const raw = landmarkLayout({ ...world, cities: [city] }, { width, height: 558 })
  const { layout } = roadNetwork(raw, territory(raw, world.citadel.delivered), [], [])
  let last = -1
  for (const checkpoint of [.2355, .45, .8, 1]) {
    const entry = { id: "working", cityId: city.id, checkpoint }
    const stop = verify(layout, [entry]).get(entry.id)!
    assert.ok(!stop.overflow && stop.slot > last, `northern approach at ${width}px must allow progress`)
    last = stop.slot
  }
}

for (const width of [360, 390, 1440]) {
  const raw = landmarkLayout(world, { width, height: 844 })
  const { layout } = roadNetwork(raw, territory(raw, world.citadel.delivered), [], [])
  const visible = verify(layout, concurrent)
  const placed = verify(layout, entries)
  if (width === 1440) {
    for (const { id } of concurrent) assert.equal(visible.get(id)?.overflow, false, id + " needs its own map target")
    assert.ok([...placed.values()].some(p => !p.overflow))
  } else {
    assert.ok([...placed.values()].some(p => p.overflow))
  }
}

const base = landmarkLayout(world, { width: 1440, height: 844 })
const [first, second] = base.cities
assert.ok(first && second)
const group = ["b", "c", "d", "e"].map((id, i) => ({ id, cityId: i < 2 ? first.id : second.id, checkpoint: .5 }))
const crowd = Array.from({ length: 150 }, (_, i) => ({ ...group[i % group.length]!, id: String(i) }))
for (const z of [.65, .8, 1, 1.4]) {
  // Both routes cross the Citadel. Only the clear stretches on either side
  // can host parties, even though a radial offset would fit above the roads.
  const layout = {
    ...base, fit: { x: 0, y: 0, z },
    roads: [
      { ...base.roads[0]!, d: "M 100 440 L 140 440 C 320 440 540 380 720 440 C 900 500 1120 440 1300 440 L 1340 440" },
      { ...base.roads[1]!, d: "M 100 340 L 100 440 L 1340 440" },
    ],
  }
  const initial = verify(layout, group)
  assert.ok([...initial.values()].every(p => !p.overflow))
  const memory = new Map([...initial].map(([id, p]) => [id, p.slot]))
  for (const changed of [[{ ...group[0]!, id: "a" }, ...group], group.slice(1)]) {
    const updated = partyLayout(layout, changed, memory)
    for (const { id } of changed) if (memory.has(id)) assert.deepEqual(updated.get(id), initial.get(id))
  }
  const packed = verify(layout, crowd)
  assert.ok([...packed.values()].some(p => p.overflow))
  assert.ok([...packed.values()].some(p => !p.overflow))
}

const traveler = group[0]!
// An unobstructed winding approach keeps all original Quest 12 checkpoints.
const clear = { ...base, roads: [{ ...base.roads[0]!, d: "M 440 620 L 480 620 C 580 560 860 680 960 620 L 1000 620" }] }
for (const checkpoint of [0, .25, .5, .8, 1]) {
  const stop = verify(clear, [{ ...traveler, checkpoint }]).get(traveler.id)!
  assert.ok(!stop.overflow)
  assert.equal(stop.slot, 16 + 68 * checkpoint)
}
for (const d of ["", "M 80 80 L 1300 80", "M 720 440 L 721 440"]) {
  const blocked = { ...base, roads: [{ ...base.roads[0]!, d }] }
  assert.equal(verify(blocked, [traveler]).get(traveler.id)?.overflow, true)
}
const dense = build(madeUpWorld({ cities: 20, quests: 150 })).world
const grid = worldLayout(dense, { width: 360, height: 640 })
const all = dense.cities.flatMap(c => c.parties.map(p => ({ id: p.id, cityId: c.id, checkpoint: p.progress })))
const results = verify(roadNetwork(grid, territory(grid, dense.citadel.delivered), [], []).layout, all)
assert.ok([...results.values()].some(p => p.overflow))
console.log("Atlas parties keep their feet on city roads, clear landmarks and retain stable targets or overflow.")
