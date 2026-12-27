import assert from "node:assert/strict"
import { madeUpWorld } from "../made-up-worlds.ts"
import { NOW } from "../made-up.ts"
import { counts } from "../../src/web/counts.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { CONTROLS_H, worldLayout, worldModel, type Box, type WorldModel } from "../../src/web/atlas/cities.ts"
import { landmarkLayout } from "../../src/web/atlas/landmarks.ts"
import { cathedralSite } from "../../src/web/atlas/cathedral-road.ts"
import { clampCamera, showBox } from "../../src/web/atlas/camera.ts"
import { territory } from "../../src/web/atlas/territory.ts"
import { skyline } from "../../src/web/atlas/sky.ts"

type Card = { box: Box; art: Box; font: number }
type Stage = { width: number; height: number }

function fixture(cities: number, quests = cities * 8) {
  const input = { ...madeUpWorld({ cities, quests }), messages: [], now: NOW }
  const scope = counts({ ...input, projects: [input.project] }).forProject(input.project.id)
  const model = atlasModel({ ...input, sending: [] })
  const world = worldModel({ ...input, scope, model })
  assert.equal(world.cities.length, cities)
  return world
}

function bounds({ box, art }: Card): Box {
  const x = Math.min(0, art.x), y = Math.min(0, art.y)
  return { x: box.x + x, y: box.y + y,
    w: Math.max(box.w, art.x + art.w) - x, h: Math.max(box.h, art.y + art.h) - y }
}

function gap(a: Box, b: Box) {
  return Math.hypot(Math.max(0, a.x - b.x - b.w, b.x - a.x - a.w),
    Math.max(0, a.y - b.y - b.h, b.y - a.y - a.h))
}

function measure(cards: Card[], z: number) {
  const boxes = cards.map(bounds)
  function nearest(distance: (a: Box, b: Box) => number) {
    const values = boxes.map(a => z * Math.min(...boxes.filter(b => b !== a).map(b => distance(a, b)))).sort((a,b) => a-b)
    const mid = Math.floor(values.length / 2)
    return { min: values[0]!, median: (values[mid]! + values[(values.length - 1) >> 1]!) / 2 }
  }
  const center = nearest((a,b) => Math.hypot(a.x - b.x + (a.w - b.w)/2, a.y - b.y + (a.h - b.h)/2))
  const sizes = cards.map(({ art, font, box }) => ({
    art: [art.w*z, art.h*z], type: font*z, target: [box.w*z, box.h*z],
  }))
  return { z, center, gap: nearest(gap), sizes }
}

// Original first four unobstructed slots. Short single-line labels with one
// count always take the minimum two lines. Reconstruct them independently of
// the current placement, including rounding the left edge of the wider art.
function originalSites(stage: Stage): Card[] {
  const height = stage.height - CONTROLS_H
  const compact = stage.width < 580
  const font = compact ? 12 : 14
  const h = Math.min(compact ? 78 : 106, Math.round(height * .18))
  const w = Math.round(h * 64 / 66), span = Math.max(82, w)
  return ([[19,32], [81,30], [18,85], [82,84]] as const).map(([x,y]) => ({
    font, art: { x: (82-w)/2, y: -h, w, h },
    box: { x: Math.round(stage.width*x/100 - span/2) + (span-82)/2,
      y: Math.round(height*y/100), w: 82, h: 2*(font+4) + 13 },
  }))
}

const failures: string[] = []
function compare(world: WorldModel, stage: Stage, name: string) {
  const slots = world.cities.map(c => [c.id, c.slot])
  const layout = landmarkLayout(world, stage)
  assert.deepEqual(landmarkLayout(world, stage), layout)
  assert.deepEqual(world.cities.map(c => [c.id, c.slot]), slots)
  assert.deepEqual(layout.cities.map(c => c.id), world.cities.map(c => c.id))
  const original = name === "grid" ? worldLayout(world, stage) : { cities: originalSites(stage), fit: { z: 1 } }
  const z = layout.fit.z
  const before = measure(original.cities, original.fit.z), after = measure(layout.cities, z)
  const label = name + " " + stage.width + "x" + stage.height
  for (const [version, metrics] of [["original", before], ["rendered", after]] as const) {
    const sizes = new Map(metrics.sizes.map(s => [JSON.stringify(s), s]))
    console.log(label, version, JSON.stringify({ ...metrics, sizes: [...sizes.values()] }))
  }
  assert.equal(z, original.fit.z)
  assert.deepEqual(after.sizes, before.sizes, label)
  for (const metric of ["center", "gap"] as const) for (const stat of ["min", "median"] as const) {
    if (after[metric][stat] <= before[metric][stat]) failures.push(label + " " + metric + " " + stat)
  }

  const obstacles = [bounds(layout.citadel), bounds(cathedralSite(layout))]
  if (layout.citadel.art.y < 0) obstacles.push(skyline(layout.width, layout.height + CONTROLS_H).sun)
  const land = territory(layout, world.citadel.delivered)
  const view = { ...stage, height: stage.height - CONTROLS_H }
  for (const city of layout.cities) {
    assert.ok(city.font*z >= 12 && Math.min(city.box.w, city.box.h)*z >= 44, label)
    const b = bounds(city)
    assert.ok(obstacles.every(other => gap(b, other) > 0), label + " " + city.id)
    obstacles.push(b)
    assert.ok(b.x >= 0 && b.y >= 0 && b.x+b.w <= layout.width && b.y+b.h <= layout.height)
    const cam = clampCamera(showBox(layout.fit, b, view), layout.fit, land, stage)
    assert.ok(b.x*z + cam.x >= -.01 && (b.x+b.w)*z + cam.x <= view.width + .01, label)
    assert.ok(b.y*z + cam.y >= -.01 && (b.y+b.h)*z + cam.y <= view.height + .01, label)
  }
  return layout.cities.map(c => [c.id, c.box])
}

// Inspect the opening frame before showBox can hide a clipped outer column.
for (const count of [8, 20]) {
  const world = fixture(count, 150)
  for (const height of [393, 414, 558]) {
    const stage = { width: 360, height }
    const original = worldLayout(world, stage)
    assert.ok(original.whole, "fixture must fit before spacing")
    const layout = landmarkLayout(world, stage)
    const { x, y, z } = layout.fit
    console.log("Opening frame", count, stage, layout.width, layout.height, layout.fit)
    assert.ok(layout.whole, count + " cities must still open whole at 360x" + height)
    if (layout.citadel.art.y >= 0) assert.equal(z, original.fit.z)
    for (const card of [layout.citadel, ...layout.cities]) {
      const b = bounds(card)
      assert.ok(x + b.x*z >= 0 && x + (b.x+b.w)*z <= stage.width, "clipped column")
      assert.ok(y + b.y*z >= 0 && y + (b.y+b.h)*z <= height - CONTROLS_H, "clipped row")
    }
  }
}

const ordinary = fixture(4), crowded = fixture(20)
for (const stage of [{ width: 360, height: 558 }, { width: 390, height: 760 }, { width: 1440, height: 900 }]) {
  let first: ReturnType<typeof compare> | undefined
  for (const [level, delivered] of [[1,0], [2,2], [3,5], [4,10], [5,20]] as const) {
    const cities = ordinary.cities.map((c, slot) => ({ ...c, name: "Fort " + slot, slot, stage: level, delivered,
      running: 1, waiting: 0, needs: 0, eta: undefined, party: undefined }))
    const positions = compare({ ...ordinary, cities }, stage, "growth " + level)
    first ??= positions
    assert.deepEqual(positions, first)
  }
  compare(crowded, stage, "grid")
}
assert.deepEqual(failures, [], "Both center distances and clear landscape gaps must increase")
