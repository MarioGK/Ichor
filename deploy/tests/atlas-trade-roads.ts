/** Sweep the visible parts of neighboring roads, independently of the routing samples. */
import assert from "node:assert/strict"
import { madeUpWorld } from "../made-up-worlds.ts"
import { counts } from "../../src/web/counts.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { worldModel } from "../../src/web/atlas/cities.ts"
import { landmarkLayout } from "../../src/web/atlas/landmarks.ts"
import { skyline } from "../../src/web/atlas/sky.ts"
import { tradeRoads } from "../../src/web/atlas/trade-roads.ts"

const { project, leaders, quests, tasks } = madeUpWorld({ cities: 7, quests: 42 })
const now = Date.now()
const model = atlasModel({ project, leaders, quests, tasks, messages: [], sending: [], now })
const scope = counts({ projects: [project], leaders, quests, tasks, now, guest: false }).forProject(project.id)
const world = worldModel({ project, leaders, quests, model, scope, now })

type Point = { x: number, y: number }
function sample(path: string): Point[] {
  const [x, y, a, b, c, d, u, v] = path.match(/-?[\d.]+/g)!.map(Number) as [number, number, number, number, number, number, number, number]
  return Array.from({ length: 81 }, (_, i) => {
    const t = i / 80, s = 1 - t
    return {
      x: s ** 3 * x + 3 * s * s * t * a + 3 * s * t * t * c + t ** 3 * u,
      y: s ** 3 * y + 3 * s * s * t * b + 3 * s * t * t * d + t ** 3 * v,
    }
  })
}

function side(a: Point, b: Point, p: Point) {
  return Math.sign((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x))
}
function crosses(one: Point[], two: Point[]) {
  for (let i = 1; i < one.length; i++) for (let j = 1; j < two.length; j++) {
    const a = one[i-1]!, b = one[i]!, c = two[j-1]!, d = two[j]!
    if (side(a,b,c) * side(a,b,d) < 0 && side(c,d,a) * side(c,d,b) < 0) return true
  }
  return false
}

let roads = 0
for (const [width, height] of [[360, 350], [360, 518], [390, 558], [730, 555], [835, 655], [1200, 780]] as const) {
  for (const count of [0, 1, 2, 4, 7, 12, 16, 20]) {
    const cities = Array.from({ length: count }, (_, slot) => ({ ...world.cities[slot % 7]!, id: String(slot), slot }))
    const layout = landmarkLayout({ ...world, cities }, { width, height })
    const before = structuredClone(layout.roads)
    const paths = tradeRoads(layout)
    assert.deepEqual(paths, tradeRoads(layout))
    assert.deepEqual(layout.roads, before, "Party routes must not change")
    if (layout.citadel.art.y >= 0 || count < 2) assert.deepEqual(paths, [])
    if (count === 7 && width >= 390) assert.ok(paths.length >= 4, `${width}px needs city links`)
    assert.ok(paths.length <= count)
    const obstacles = [skyline(width, height).sun, ...[layout.citadel, ...layout.cities].flatMap(({ box, art }) =>
      [box, { ...art, x: box.x + art.x, y: box.y + art.y }])]
    const links = paths.map(sample)
    for (const [i, link] of links.entries()) {
      roads++
      for (const { x, y } of link) {
        assert.ok(x >= 0 && x <= width && y >= 0 && y <= layout.height)
        assert.ok(!obstacles.some(r => x > r.x + .01 && x < r.x + r.w - .01 && y > r.y + .01 && y < r.y + r.h - .01),
          `${width}px road ${i} intersects a label, fort or sun`)
      }
      assert.ok(!links.slice(0, i).some(previous => crosses(previous, link)), "Trade roads must not cross one another")
    }
  }
}
console.log(`${roads} city connections clear the sun, settlements, labels and each other in 48 layouts. Party routes unchanged.`)
