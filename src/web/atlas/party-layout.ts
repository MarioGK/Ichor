import type { Box, WorldLayout } from "./cities.ts"

type Point = { x: number; y: number }
type Placement = { slot: number; dx: number; dy: number; overflow: boolean }

// CSS offset-distance measures length, not the parameter of a Bézier curve.
// Landmarks emit a single cubic and the grid emits straight M/L segments.
function roadMeasure(d: string) {
  const tokens = d.split(" ")
  const point = (i: number) => ({ x: Number(tokens[i]), y: Number(tokens[i + 1]) })
  const start = point(1)
  const points = [start]
  if (tokens[3] === "C") {
    const a = point(4), b = point(6), end = point(8)
    for (let i = 1; i <= 64; i++) {
      const t = i / 64, u = 1 - t
      const at = (k: keyof Point) =>
        u ** 3 * start[k] + 3 * u * u * t * a[k] + 3 * u * t * t * b[k] + t ** 3 * end[k]
      points.push({ x: at("x"), y: at("y") })
    }
  } else {
    for (let i = 4; i < tokens.length; i += 3) points.push(point(i))
  }
  let length = 0
  const segments = points.slice(1).map((to, i) => {
    const from = points[i]!
    const dx = to.x - from.x, dy = to.y - from.y
    const size = Math.hypot(dx, dy)
    length += size
    return { from, dx, dy, size }
  })
  return (checkpoint: number) => {
    let remaining = length * (.16 + .68 * checkpoint)
    for (const { from, dx, dy, size } of segments) {
      if (size && remaining <= size) {
        return { x: from.x + dx * remaining / size, y: from.y + dy * remaining / size }
      }
      remaining -= size
    }
    return points[points.length - 1]!
  }
}

// Slot numbers describe fixed screen offsets. Search nearest first, keeping
// parties within two group heights of their road even on very large maps.
const slots: Point[] = []
for (let x = -192; x <= 192; x += 8) {
  for (let y = -192; y <= 192; y += 8) {
    if (x * x + y * y <= 192 ** 2) slots.push({ x, y })
  }
}
slots.sort((a, b) => a.x * a.x + a.y * a.y - b.x * b.x - b.y * b.y)

export function partyLayout(
  layout: WorldLayout,
  entries: readonly { id: string; cityId: string; checkpoint: number }[],
  previous: ReadonlyMap<string, number>,
): Map<string, Placement> {
  const roads = new Map(layout.roads.map(r => [r.id, roadMeasure(r.d)]))
  const occupied: Box[] = []
  for (const { box, art } of [layout.citadel, ...layout.cities]) {
    occupied.push(box, { ...art, x: box.x + art.x, y: box.y + art.y })
  }
  const z = layout.fit.z
  // At fit, include the full crew, number and touch target around the foot anchor.
  // Allow two extra pixels per edge for curve sampling and browser rounding.
  const w = 84 / z, h = 100 / z
  const result = new Map<string, Placement>()
  const pending = []
  const ordered = [...entries].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  for (const { id, cityId, checkpoint } of ordered) {
    const anchor = roads.get(cityId)?.(checkpoint)
    const place = (slot: number) => {
      const offset = slots[slot]
      if (!anchor || !offset) return false
      const dx = offset.x / z, dy = offset.y / z
      const x = anchor.x + dx - w / 2, y = anchor.y + dy - 62 / z
      if (x < 0 || y < 0 || x + w > layout.width || y + h > layout.height) return false
      if (occupied.some(b => x < b.x + b.w && x + w > b.x && y < b.y + b.h && y + h > b.y)) return false
      occupied.push({ x, y, w, h })
      result.set(id, { slot, dx, dy, overflow: false })
      return true
    }
    // Reserve every valid old position before a newcomer can take one.
    const old = previous.get(id)
    if (old === undefined || !place(old)) pending.push({ id, anchor, place })
  }
  for (const { id, anchor, place } of pending) {
    if (!anchor || !slots.some((_, slot) => place(slot))) {
      result.set(id, { slot: -1, dx: 0, dy: 0, overflow: true })
    }
  }
  return result
}
