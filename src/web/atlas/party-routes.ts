import type { WorldLayout } from "./cities.ts"
import { parseRoad, roadSvg } from "./road-geometry.ts"

export type JourneyLeg = "outbound" | "review" | "repair" | "home"
type Lane = ReturnType<typeof parseRoad>
type Point = Lane[number]["a"]
const same = (p: Point, q: Point) => p.x === q.x && p.y === q.y
const reverse = (lane: Lane): Lane =>
  lane.slice().reverse().map(({ a, b, c, d }) => ({ a: b, b: a, c: d, d: c }))

// Grid gutters split at every branch before smoothing. Preserve the exact
// Beziers on both sides and turn at the last common vertex, never a nearby pixel.
function join(from: Lane, to: Lane): Lane | undefined {
  for (let i = from.length; i >= 0; i--) {
    const p = i ? from[i-1]!.b : from[0]!.a
    const j = to.findIndex(s => same(s.a, p))
    if (j >= 0) return [...reverse(from.slice(i)), ...to.slice(j)]
  }
}

export function journeyPath(layout: WorldLayout, cathedralPath: string, cityId: string, leg: JourneyLeg): string | undefined {
  const road = layout.roads.find(r => r.id === cityId)?.d
  if (road && !/^M[^M]+[LCHV][^M]*$/.test(road)) return
  if (leg === "outbound") return road || undefined
  if (!/^M[^M]+[LCHV][^M]*$/.test(cathedralPath) || (!road && leg !== "home")) return
  const entrance = parseRoad(cathedralPath)
  if (!entrance.length) return
  const junction = entrance[0]!.a
  const city = road ? parseRoad(road) : []
  // The Cathedral branches either at a Citadel gate or on a grid trunk.
  for (const r of layout.roads) {
    if (!r.d) continue
    const trunk = parseRoad(r.d)
    const branch = trunk.findIndex(s => same(s.a, junction))
    if (branch < 0) continue
    const outward = [...trunk.slice(0, branch), ...entrance]
    if (leg === "home") return roadSvg(reverse(outward))
    if (!city.length) return
    const route = join(city, outward)
    if (route) return roadSvg(leg === "repair" ? reverse(route) : route)
  }
  if (leg === "home") {
    // Before the first settlement the link itself starts at the Citadel.
    const { box, art } = layout.citadel
    const inside = (x: number, y: number, w: number, h: number) =>
      junction.x >= x && junction.x <= x+w && junction.y >= y && junction.y <= y+h
    if (inside(box.x,box.y,box.w,box.h) || inside(box.x+art.x,box.y+art.y,art.w,art.h))
      return roadSvg(reverse(entrance))
    return
  }
  if (!city.length) return
  for (const d of layout.gateRoads ?? []) {
    const lane = parseRoad(d)
    if (!same(lane[0]!.a, city[0]!.a) || !same(lane.at(-1)!.b, junction)) continue
    const route = [...reverse(city), ...lane, ...entrance]
    return roadSvg(leg === "repair" ? reverse(route) : route)
  }
}
