import assert from "node:assert/strict"
import { existsSync } from "node:fs"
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

// Regression image 01a2b52277c6eb6fd05045e7, 1325 × 840. The parties above
// Scheduling and General had left both roads. Check the whole painted network,
// including the two distinct Citadel exits, before looking at any placements.
assert.ok(existsSync(new URL("../../src/web/atlas/party-routes.ts", import.meta.url)),
  "Missing multi-leg routing from city gates to the Cathedral and back to the Citadel")
const { journeyPath } = await import("../../src/web/atlas/party-routes.ts")
const { worldRoadNetwork } = await import("../../src/web/atlas/world-map.tsx")
const { cathedralGate } = await import("../../src/web/atlas/cathedral.tsx")
const { riverField } = await import("../../src/web/atlas/river-field.ts")
type Point = { x: number; y: number }
const distance = (a: Point, b: Point) => Math.hypot(a.x-b.x, a.y-b.y)
const near = (a: Point, b: Point) => distance(a,b) < .001

// Compare oriented edges against SVG commands, independent of the planner.
// A chord, reversed control handles or a hidden second move fails this check.
function edges(d: string) {
  const commands = Array.from(d.matchAll(/([MLC])([^MLC]*)/g))
  assert.equal(commands.filter(m => m[1] === "M").length, 1)
  const nodes = commands.map(m => m[2]!.trim().split(/[ ,]+/).map(Number))
  return nodes.slice(1).map((n,i) => [...nodes[i]!.slice(-2), ...n])
}
function backwards(edge: number[]) {
  const result: number[] = []
  for (let i = edge.length-2; i >= 0; i -= 2) result.push(edge[i]!, edge[i+1]!)
  return result
}
function foot(d: string, slot: number) {
  const path = roadPoints(d)
  const lengths = path.map((p,i) => i ? distance(p,path[i-1]!) : 0)
  let remaining = lengths.reduce((a,b) => a+b,0)*slot/100
  for (let i = 1; i < path.length; i++) {
    const size = lengths[i]!
    if (size && remaining <= size) {
      const a = path[i-1]!, b = path[i]!
      return { x: a.x+(b.x-a.x)*remaining/size, y: a.y+(b.y-a.y)*remaining/size }
    }
    remaining -= size
  }
  return path.at(-1)!
}
const legs = ["outbound", "review", "repair", "home"] as const
let wetFeet = 0
for (const [width,height,count] of [[1325,840,2],[360,640,20],[390,558,3],[1440,844,6]] as const) {
  const cities = dense.cities.slice(0,count).map((c,i) => ({ ...c, slot: width === 1325 && i ? 11 : i }))
  const raw = landmarkLayout({ ...dense, cities }, { width, height })
  const land = territory(raw, dense.citadel.delivered)
  const network = worldRoadNetwork(raw, land)
  const { layout, cathedral, links, bridges } = network
  const entrance = links.at(-1)!
  const gate = cathedralGate(cathedral)
  const painted = new Set<string>()
  for (const d of [...layout.roads.map(r => r.d), ...(layout.gateRoads ?? []), entrance]) {
    for (const e of edges(d)) {
      painted.add(e.join())
      painted.add(backwards(e).join())
    }
  }
  const wet = riverField(land, layout.citadel.art.y < 0)
  const decks = bridges.flatMap(roadPoints)
  const starts = layout.roads.map(r => roadPoints(r.d)[0]!)
  const traffic = layout.roads.flatMap(({ id, d }) => {
    const cityGate = roadPoints(d).at(-1)!
    const paths = legs.map(leg => {
      const path = journeyPath(layout, entrance, id, leg)
      assert.ok(path, width + " " + id + " " + leg)
      for (const e of edges(path)) assert.ok(painted.has(e.join()), "unpainted shortcut " + e)
      const points = roadPoints(path)
      const start = points[0]!, end = points.at(-1)!
      if (leg === "outbound") assert.equal(path, d)
      if (leg === "review") assert.ok(near(start,cityGate) && near(end,gate))
      if (leg === "repair") assert.ok(near(start,gate) && near(end,cityGate))
      if (leg === "home") assert.ok(near(start,gate) && starts.some(s => near(s,end)))
      for (const p of points) if (wet(p.x+land.offset,p.y)) {
        wetFeet++
        assert.ok(decks.some(q => distance(p,q) < 2.6), "missing bridge at " + JSON.stringify(p))
      }
      return path
    })
    assert.deepEqual(edges(paths[2]!), edges(paths[1]!).reverse().map(backwards))
    return legs.map((leg,i) => ({ id: id+leg, cityId: id, leg, road: paths[i]!, crew: i*2, checkpoint: .5 }))
  })
  const placed = partyLayout(layout, traffic, new Map(), cathedral)
  assert.deepEqual(placed, partyLayout(layout, traffic.slice().reverse(), new Map(), cathedral))
  assert.equal(placed.size, traffic.length)
  const ground = layout.citadel.art.y < 0 ? skyline(layout.width,layout.height+CONTROLS_H).ground : 0
  const walls = [layout.citadel,...layout.cities,cathedral].flatMap(({box,art}) =>
    [box, { ...art, x: box.x+art.x, y: box.y+art.y }])
  for (const entry of traffic) {
    const p = placed.get(entry.id)!
    if (p.overflow) continue
    assert.equal(p.feet.length, 1+entry.crew)
    assert.equal(p.slot,p.feet[0])
    assert.ok(near(foot(entry.road,p.slot),p))
    for (const [i,slot] of p.feet.entries()) {
      assert.ok(slot >= 0 && slot <= 100 && (!i || slot < p.feet[i-1]!))
      const q = foot(entry.road,slot)
      assert.ok(q.y >= ground)
      assert.ok(!walls.some(b => q.x > b.x && q.x < b.x+b.w && q.y > b.y && q.y < b.y+b.h))
    }
  }
  assert.equal(journeyPath(layout,"",cities[0]!.id,"review"), undefined)
  assert.equal(journeyPath(layout,entrance,"absent","repair"), undefined)
  assert.equal(journeyPath(layout,"M 1 1 L 2 2",cities[0]!.id,"review"), undefined)
}
assert.ok(wetFeet > 0)

const opposing = Array.from({length: 24}, (_,i) => ({
  ...traveler, id: "file"+String(i).padStart(2,"0"), leg: legs[i%4]!, crew: i%7,
  road: i%2 ? "M 1000 620 L 440 620" : "M 440 620 L 1000 620",
}))
const files = partyLayout(clear, opposing, new Map())
const targets: { left: number; right: number }[] = []
for (const entry of opposing) {
  const p = files.get(entry.id)!
  if (p.overflow) continue
  assert.equal(p.feet.length, 1+entry.crew)
  const xs = p.feet.map(s => foot(entry.road,s).x)
  const left = Math.min(p.x-40, ...xs.map(x => x-12))
  const right = Math.max(p.x+40, ...xs.map(x => x+12))
  for (const t of targets) assert.ok(left >= t.right || right <= t.left)
  targets.push({left,right})
}
assert.ok(targets.length >= 3 && targets.length < opposing.length)
// A party moving north across a horizontal file must never sweep through
// its tap target, even though the two entries use different path strings.
const crossing = [
  { ...opposing[0]!, road: "M 440 620 L 1000 620" },
  { ...opposing[1]!, road: "M 720 740 L 720 580", crew: 0 },
]
const open = { ...clear, cities: [], citadel: { ...clear.citadel, box: { ...clear.citadel.box, x: 0, y: 300 } } }
const away = { ...cathedralLayout(clear), box: { ...cathedralLayout(clear).box, x: 100, y: 600 } }
const moving = partyLayout(open, crossing, new Map(), away)
const horizontal = moving.get(crossing[0]!.id)!, vertical = moving.get(crossing[1]!.id)!
assert.ok(!horizontal.overflow && !vertical.overflow)
assert.ok(foot(crossing[1]!.road, vertical.end).y >= horizontal.y+78)
const reroute = { ...opposing[0]!, road: "M 440 70 L 1000 70" }
assert.ok(partyLayout(clear,[reroute],new Map([[reroute.id,50]])).get(reroute.id)!.overflow)
console.log("Every journey follows painted edges and bridge decks, with separate targets for opposing crews.")
