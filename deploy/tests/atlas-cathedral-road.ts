import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { madeUpWorld } from "../made-up-worlds.ts"
import { counts } from "../../src/web/counts.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { CONTROLS_H, worldModel, type Box } from "../../src/web/atlas/cities.ts"
import { landmarkLayout } from "../../src/web/atlas/landmarks.ts"
import { riverField } from "../../src/web/atlas/river-field.ts"
import { skyline } from "../../src/web/atlas/sky.ts"
import { territory } from "../../src/web/atlas/territory.ts"
import { tradeRoads } from "../../src/web/atlas/trade-roads.ts"
import { WorldView } from "../../src/web/atlas/world-map.tsx"

type Point = { x: number; y: number }
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const inside = (p: Point, r: Box) =>
  p.x > r.x + .001 && p.x < r.x + r.w - .001 && p.y > r.y + .001 && p.y < r.y + r.h - .001

// Subdivide the actual SVG independently of the router and party sampler.
function sample(path: string) {
  const points: Point[] = []
  for (const [, op, args] of path.matchAll(/([MLC])([^MLC]*)/g)) {
    const n = args!.trim().split(/[ ,]+/).map(Number)
    assert.equal(n.length, op === "C" ? 6 : 2, path)
    assert.ok(n.every(Number.isFinite), path)
    const b = { x: n.at(-2)!, y: n.at(-1)! }
    if (op === "M") {
      assert.equal(points.length, 0)
      points.push(b)
      continue
    }
    const a = points.at(-1)!
    const c = { x: n[0]!, y: n[1]! }, d = { x: n[2]!, y: n[3]! }
    const length = op === "C" ? distance(a,c) + distance(c,d) + distance(d,b) : distance(a,b)
    const steps = Math.ceil(length * 4)
    for (let i = 1; i < steps; i++) {
      const t = i / steps, s = 1 - t
      const at = (k: keyof Point) => op === "L" ? s*a[k] + t*b[k]
        : s**3*a[k] + 3*s*s*t*c[k] + 3*s*t*t*d[k] + t**3*b[k]
      points.push({ x: at("x"), y: at("y") })
    }
    points.push(b)
  }
  assert.ok(points.length > 1)
  return points
}

const { project, leaders, quests, tasks } = madeUpWorld({ cities: 7, quests: 42 })
const now = Date.now()
const model = atlasModel({ project, leaders, quests, tasks, messages: [], sending: [], now })
const scope = counts({ projects: [project], leaders, quests, tasks, now, guest: false }).forProject(project.id)
const base = worldModel({ project, leaders, quests, model, scope, now })
const noop = () => {}
let wetSamples = 0
for (const [name, width, height, count] of [
  ["reference", 1325, 840, 2], ["empty", 360, 414, 0], ["ordinary", 390, 558, 4],
  ["expanded", 1440, 900, 6], ["grid", 360, 518, 24], ["full grid", 390, 518, 26],
  ["short", 360, 280, 3], ["narrow", 270, 480, 2], ["river", 900, 700, 0],
  ["landscape", 768, 360, 4], ["phone bend", 390, 558, 5],
] as const) {
  const cities = Array.from({ length: count }, (_, i) => ({
    ...base.cities[i % base.cities.length]!, id: String(i), slot: name === "reference" && i === 1 ? 11 : i,
  }))
  const world = { ...base, cities }
  const layout = landmarkLayout(world, { width, height })
  // Put the empty Citadel on the opposite bank to force a real crossing.
  if (name === "river") layout.citadel.box.x = 75
  const land = territory(layout, world.citadel.delivered)
  const props = { project, world, layout, selectedId: null, onSelectCitadel: noop, onSelectCity: noop }
  const html = renderToStaticMarkup(createElement(WorldView, props))
  const links = Array.from(html.matchAll(/<path\b(?=[^>]*\sclass="atlas-trade")[^>]*\sd="([^"]+)"/g), m => m[1]!)
  // On the original map the only links were city-to-city trade roads.
  assert.equal(links.length, tradeRoads(layout).length + 1, name + ": missing Cathedral road")

  const { worldRoadNetwork } = await import("../../src/web/atlas/world-map.tsx")
  const { cathedralRoad } = await import("../../src/web/atlas/cathedral-road.ts")
  const { cathedralGate } = await import("../../src/web/atlas/cathedral.tsx")
  const network = worldRoadNetwork(layout, land)
  assert.deepEqual(network, worldRoadNetwork(layout, land))
  assert.deepEqual(network.links, links)
  assert.equal(renderToStaticMarkup(createElement(WorldView, { ...props, network, land })), html)
  const { box, art } = network.cathedral
  const end = { x: box.x + art.x + art.w / 2,
    y: box.y + art.y + art.h / 2 + 33 * Math.min(art.w / 64, art.h / 72) }
  assert.deepEqual(cathedralGate(network.cathedral), end)
  const button = html.match(/<button[^>]*class="atlas-cathedral"[^>]*>/)?.[0]
  assert.ok(button?.includes(`left:${box.x}px`) && button.includes(`top:${box.y}px`))
  assert.ok(box.y + box.h <= land.height)
  if (name === "reference") assert.ok(end.x > width / 2 && end.y < height / 2)
  const path = sample(links.at(-1)!)
  const raw = sample(cathedralRoad(layout, network.cathedral))
  assert.deepEqual(path[0], raw[0])
  assert.deepEqual(path.at(-1), end)
  assert.deepEqual(raw.at(-1), end)
  const start = path[0]!
  const home = layout.citadel
  const sky = home.art.y < 0
  const { ground, sun } = skyline(layout.width, layout.height + CONTROLS_H)
  const walls = layout.cities.flatMap(({ box, art }) => [box, { ...art, x: box.x + art.x, y: box.y + art.y }])
  if (sky) walls.push(sun)
  const cathedralWalls = [box, { ...art, x: box.x + art.x, y: box.y + art.y, h: end.y - box.y - art.y }]
  walls.push(...cathedralWalls)
  const hub = { x: home.box.x + home.art.x, y: home.box.y + home.art.y, w: home.art.w, h: home.art.h }
  const touches = (p: Point, r: Box) => p.x >= r.x && p.x <= r.x+r.w && p.y >= r.y && p.y <= r.y+r.h
  const roads = network.layout.roads
  assert.deepEqual(roads.map(r => r.id), layout.roads.map(r => r.id))
  for (const road of roads) {
    assert.ok(html.includes(`d="${road.d}"`))
    assert.ok(!sample(road.d).some(p => cathedralWalls.some(r => inside(p, r))),
      `${name}: city road ${road.id} crosses the Cathedral`)
  }
  if (roads.length) {
    assert.ok(roads.some(r => {
      const route = sample(r.d)
      return route.some(p => distance(start, p) < 1e-8)
        && (touches(route[0]!, home.box) || touches(route[0]!, hub))
    }) || (sky && (touches(start, hub) || touches(start, home.box))), name + ": disconnected junction")
  } else assert.ok(touches(start, hub) || touches(start, home.box))
  const wet = riverField(land, sky)
  const decks = network.bridges.flatMap(d => {
    assert.ok(html.includes(`d="${d}"`))
    return sample(d)
  })
  for (const p of path) {
    assert.ok(p.x >= 0 && p.x <= layout.width && p.y >= (sky ? ground : 0) && p.y <= network.height, name)
    assert.ok(!walls.some(r => inside(p, r)), name + ": blocked at " + JSON.stringify(p))
    if (wet(p.x + land.offset, p.y)) {
      wetSamples++
      assert.ok(decks.some(q => distance(p, q) <= 2.5), name + ": missing deck at " + JSON.stringify(p))
    }
  }
  console.log(name, width, height, path.length, "samples from", start, "to", end)
}
assert.ok(wetSamples > 0, "expected a river crossing")
