import { cathedralGate, cathedralLayout, type CathedralLayout } from "./cathedral.tsx"
import { CONTROLS_H, type WorldLayout } from "./cities.ts"
import { skyline } from "./sky.ts"

/** On a completely occupied grid use the already pannable land to the south.
 * Keep the terrain, camera, city slots and their original road coordinates fixed. */
export function cathedralSite(layout: WorldLayout) {
  const cathedral = cathedralLayout(layout)
  if (!cathedral.fallback) return cathedral
  const { box, art } = cathedral
  return { ...cathedral, box: { ...box, y: layout.height + CONTROLS_H + 8 - art.y } }
}

export function cathedralRoad(layout: WorldLayout, cathedral: CathedralLayout): string {
  const end = cathedralGate(cathedral)
  const { box, art } = layout.citadel
  const sky = art.y < 0
  const floor = sky ? skyline(layout.width, layout.height + CONTROLS_H).ground : 0
  // Radial routes retain their Citadel gate. In the grid every interior
  // gutter vertex survives smoothing, so branch at the closest one.
  const atCitadel = ({ x, y }: typeof end) =>
    (x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h)
    || (x >= box.x + art.x && x <= box.x + art.x + art.w && y >= box.y + art.y && y <= box.y)
  const junctions = layout.roads.flatMap(({ d }) => {
    const points = Array.from(d.matchAll(/[ML]\s*([-\d.]+)[ ,]+([-\d.]+)/g),
      m => ({ x: Number(m[1]), y: Number(m[2]) }))
    return sky ? points.slice(0, 1).filter(atCitadel) : points.slice(1, -1)
  }).filter(p => p.y >= floor && p.y <= layout.height)
  const distance = (p: typeof end) => Math.hypot(p.x - end.x, p.y - end.y)
  const right = end.x >= box.x + box.w / 2
  const start = junctions.sort((a, b) => distance(a) - distance(b))[0] ?? (sky
    ? { x: box.x + art.x + (right ? art.w : 0), y: Math.max(floor, box.y - 8) }
    : { x: box.x + box.w / 2, y: box.y + box.h })
  return `M ${start.x} ${start.y} L ${end.x} ${end.y + 6} L ${end.x} ${end.y}`
}
