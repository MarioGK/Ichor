import { cathedralLayout } from "./cathedral.tsx"
import { CONTROLS_H, type Box, type WorldLayout } from "./cities.ts"
import { roadPoints } from "./road-geometry.ts"
import { skyline } from "./sky.ts"

export type PartyPosition = { slot: number; start: number; end: number; roomy: boolean }
type Placement = (PartyPosition & { overflow: false; x: number; y: number }) | { slot: -1; overflow: true }
type Stop = { distance: number; box: Box }
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

// A slot is a percentage of arc length along the rendered road, including gate stubs and bridge decks.
// Keep continuous clear runs separate so a walk never crosses a blocked interval.
function stops(d: string, layout: WorldLayout, ground: number, obstacles: Box[]) {
  const points = roadPoints(d)
  let length = 0
  const lengths = points.map((p, i) => {
    const prev = points[i - 1]
    if (prev) length += Math.hypot(p.x - prev.x, p.y - prev.y)
    return length
  })
  const runs: Stop[][] = []
  if (!length) return runs
  const z = layout.fit.z
  let run: Stop[] = []
  for (const [i, { x, y }] of points.entries()) {
    // The foot is 42px down the target. Include the rear rank, badge and tag,
    // with a margin for the sampled curve and browser rounding.
    const box = { x: x - 42/z, y: y - 58/z, w: 84/z, h: 82/z }
    if (y < ground + 2 || box.x < 0 || box.y < 0 || box.x + box.w > layout.width ||
        box.y + box.h > layout.height || obstacles.some(b => overlaps(box, b))) {
      run = []
      continue
    }
    if (!run.length) runs.push(run)
    run.push({ distance: lengths[i]! / length * 100, box })
  }
  return runs
}

export function partyLayout(
  layout: WorldLayout,
  entries: readonly { id: string; cityId: string; checkpoint: number }[],
  previous: ReadonlyMap<string, number>,
  cathedral = cathedralLayout(layout),
): Map<string, Placement> {
  const obstacles: Box[] = []
  for (const { box, art } of [layout.citadel, ...layout.cities, cathedral]) {
    obstacles.push(box, { ...art, x: box.x + art.x, y: box.y + art.y })
  }
  const ground = layout.citadel.art.y < 0 ? skyline(layout.width, layout.height + CONTROLS_H).ground : 0
  const roads = new Map(layout.roads.filter(r => r.d).map(r => [r.id, stops(r.d, layout, ground, obstacles)]))
  const occupied: Box[] = []
  const result = new Map<string, Placement>()
  const pending: (() => void)[] = []
  const ordered = [...entries].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  for (const { id, cityId, checkpoint } of ordered) {
    const runs = roads.get(cityId) ?? []
    const place = (stop: Stop, run: Stop[]) => {
      if (obstacles.some(b => overlaps(stop.box, b)) || occupied.some(b => overlaps(stop.box, b))) return false
      occupied.push(stop.box)
      const start = run[0]!.distance, end = run.at(-1)!.distance
      const z = layout.fit.z
      const label = { ...stop.box, x: stop.box.x - 38/z, w: 160/z, h: 128/z }
      const roomy = label.x >= 0 && label.x + label.w <= layout.width && label.y + label.h <= layout.height &&
        !obstacles.some(b => overlaps(label, b))
      const x = stop.box.x + 42/z, y = stop.box.y + 58/z
      result.set(id, { slot: stop.distance, start, end, roomy, x, y, overflow: false })
      return true
    }
    // Interpolate between adjacent clear samples for smooth progress, even
    // when only a short stretch of the gate approach is available.
    const at = (run: Stop[], distance: number): Stop => {
      const i = run.findIndex(s => s.distance >= distance)
      if (i < 0) return run.at(-1)!
      const b = run[i]!
      if (!i || b.distance === distance) return b
      const a = run[i - 1]!
      const t = (distance - a.distance) / (b.distance - a.distance)
      const x = a.box.x + t * (b.box.x - a.box.x)
      const y = a.box.y + t * (b.box.y - a.box.y)
      return { distance, box: { ...a.box, x, y } }
    }
    // Reserve every valid old position before a newcomer can take one.
    const old = previous.get(id)
    if (old !== undefined && runs.some(run => old >= run[0]!.distance && old <= run.at(-1)!.distance &&
        place(at(run, old), run))) continue
    pending.push(() => {
      const ideal = 16 + 68 * checkpoint
      const candidates = runs.flatMap(run => {
        const start = run[0]!.distance, end = run.at(-1)!.distance
        // Preserve 16–84% on open roads and compress the journey at obstructed gates.
        const from = Math.max(start, 16), to = Math.min(end, 84)
        const target = from < to ? from + (to - from) * checkpoint : start + (end - start) * checkpoint
        return [at(run, target), ...run].map(stop => ({
          stop, run, cost: Math.abs(stop.distance - target) + Math.abs(target - ideal),
        }))
      })
      candidates.sort((a, b) => a.cost - b.cost)
      if (!candidates.some(({ stop, run }) => place(stop, run))) {
        result.set(id, { slot: -1, overflow: true })
      }
    })
  }
  for (const assign of pending) assign()
  return result
}
