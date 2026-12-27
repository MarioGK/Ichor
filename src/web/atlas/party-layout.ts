import { cathedralLayout } from "./cathedral.tsx"
import { CONTROLS_H, type Box, type WorldLayout } from "./cities.ts"
import type { JourneyLeg } from "./party-routes.ts"
import { roadPoints } from "./road-geometry.ts"
import { skyline } from "./sky.ts"

export type PartyPosition = { slot: number; start: number; end: number; roomy: boolean; feet: number[] }
type Placement = (PartyPosition & { overflow: false; x: number; y: number }) | { slot: -1; overflow: true }
type Entry = {
  id: string
  cityId: string
  checkpoint: number
  road?: string
  leg?: JourneyLeg
  crew?: number // visible companions, excluding the lead
}
type Stop = { distance: number; box: Box }
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

// A slot is a percentage of arc length along the rendered road, including gate stubs and bridge decks.
// Keep continuous clear runs separate so a walk never crosses a blocked interval.
function stops(d: string, layout: WorldLayout, ground: number, obstacles: Box[], formation: boolean, height: number) {
  const points = roadPoints(d)
  let length = 0
  const lengths = points.map((p, i) => {
    const prev = points[i - 1]
    if (prev) length += Math.hypot(p.x - prev.x, p.y - prev.y)
    return length
  })
  const runs: Stop[][] = []
  const z = layout.fit.z
  if (!length) return { runs, length }
  let run: Stop[] = []
  for (const [i, { x, y }] of points.entries()) {
    // The foot is 42px down the target. Include the rear rank, badge and tag,
    // with a margin for the sampled curve and browser rounding.
    const box = { x: x - 42/z, y: y - 58/z, w: 84/z, h: 82/z }
    // A companion can use the narrow approach behind a lead whose tag
    // already clears the gate. Recheck the larger lead at each candidate.
    const body = formation ? companion(box,z) : box
    if (y < ground + 2 || body.x < 0 || body.y < 0 || body.x + body.w > layout.width ||
        body.y + body.h > height || obstacles.some(b => overlaps(body, b))) {
      run = []
      continue
    }
    if (!run.length) runs.push(run)
    run.push({ distance: lengths[i]! / length * 100, box })
  }
  return { runs, length }
}

function companion(box: Box, z: number): Box {
  return { x: box.x+28/z, y: box.y+22/z, w: 28/z, h: 40/z }
}

export function partyLayout(
  layout: WorldLayout,
  entries: readonly Entry[],
  previous: ReadonlyMap<string, number>,
  cathedral = cathedralLayout(layout),
): Map<string, Placement> {
  const obstacles: Box[] = []
  for (const { box, art } of [layout.citadel, ...layout.cities, cathedral]) {
    obstacles.push(box, { ...art, x: box.x + art.x, y: box.y + art.y })
  }
  const ground = layout.citadel.art.y < 0 ? skyline(layout.width, layout.height + CONTROLS_H).ground : 0
  const roads = new Map(layout.roads.map(r => [r.id, r.d]))
  const cache = new Map<string, ReturnType<typeof stops>>()
  const z = layout.fit.z
  // On pannable grids fit centers the Citadel. Convert the fixed controls
  // strip back to world coordinates, leaving the southern approach usable.
  if (!layout.whole || cathedral.box.y > layout.height) {
    const b = layout.citadel.box
    const left = -layout.fit.x/z, right = layout.whole ? layout.width-left : 2*b.x+b.w-left
    const y = (layout.whole ? layout.height : 2*b.y+b.h)+layout.fit.y/z
    obstacles.push({ x: left, y, w: 104/z, h: CONTROLS_H/z },
      { x: right-142/z, y, w: 142/z, h: CONTROLS_H/z })
  }
  const walks: (() => void)[] = []
  const occupied: Box[] = []
  const result = new Map<string, Placement>()
  const pending: (() => void)[] = []
  const ordered = [...entries].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  for (const { id, cityId, checkpoint, road, leg, crew = 0 } of ordered) {
    const d = road ?? (!leg || leg === "outbound" ? roads.get(cityId) : undefined)
    if (!d || !/^M[^M]+[LCHV][^M]*$/.test(d)) {
      result.set(id, { slot: -1, overflow: true })
      continue
    }
    const journey = !!(leg || road || crew)
    const key = journey ? "journey:"+d : d
    const height = journey && !cathedral.inControls ? Math.max(layout.height, cathedral.box.y+cathedral.box.h) : layout.height
    if (!cache.has(key)) cache.set(key, stops(d, layout, ground, obstacles, journey, height))
    const { runs, length } = cache.get(key)!
    const clear = (b: Box) => b.x >= 0 && b.y >= 0 && b.x+b.w <= layout.width && b.y+b.h <= height &&
      !obstacles.some(o => overlaps(b,o))
    const companions = Math.max(0, Math.min(6, Math.floor(crew)))
    // Interpolate between adjacent clear samples for smooth progress, even
    // when only a short stretch of the gate approach is available.
    const at = (run: Stop[], distance: number): Stop => {
      let lo = 0, hi = run.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (run[mid]!.distance < distance) lo = mid + 1
        else hi = mid
      }
      const i = lo
      if (i === run.length) return run.at(-1)!
      const b = run[i]!
      if (!i || b.distance === distance) return b
      const a = run[i - 1]!
      const t = (distance - a.distance) / (b.distance - a.distance)
      const x = a.box.x + t * (b.box.x - a.box.x)
      const y = a.box.y + t * (b.box.y - a.box.y)
      return { distance, box: { ...a.box, x, y } }
    }
    const place = (stop: Stop, run: Stop[], spacing = 18): boolean => {
      const free = (box: Box) => !occupied.some(b => overlaps(box, b)) && clear(box)
      if (!free(stop.box)) return false
      const first = run[0]!.distance, end = run.at(-1)!.distance
      // Tighten the file on short approaches. Every foot uses the same
      // absolute CSS distance system, including when the path is reversed.
      const stride = companions ? Math.min(spacing, (stop.distance-first)*length*z/100/companions) : 0
      if (companions && stride < 8) return false
      const gap = stride*100/(length*z)
      const formation = (lead: number) => Array.from({ length: companions+1 }, (_, i) => Math.max(first, lead-i*gap))
      const feet = formation(stop.distance)
      const boxes = (lead: number) => formation(lead).map((d,i) => {
        const box = at(run,d).box
        return i ? companion(box,z) : box
      })
      const reserved = boxes(stop.distance)
      if (!reserved.every(free)) return stride > 8 && place(stop, run, 8)
      occupied.push(...reserved)
      const start = Math.min(stop.distance, first + companions*gap)
      const fitsLabel = (box: Box) => clear({ ...box, x: box.x - 38/z, w: 160/z, h: 128/z })
      const roomy = (!journey || entries.length === 1) && fitsLabel(stop.box)
      const x = stop.box.x + 42/z, y = stop.box.y + 58/z
      const placement = { slot: stop.distance, start, end, roomy, x, y, feet, overflow: false as const }
      result.set(id, placement)
      // Reserve stationary targets first. Then grow disjoint transition
      // intervals, including across paths that share no route identity.
      if (journey) walks.push(() => {
        const swept: Box[] = []
        const extend = (direction: number) => {
          let limit = stop.distance
          const step = 200/(length*z)
          const bound = direction < 0 ? start : end
          while (limit !== bound) {
            const next = limit + direction*Math.min(step, Math.abs(bound-limit))
            if (next === limit) break
            const frame = boxes(next)
            if (frame.some(b => !clear(b) || occupied.some(other => overlaps(b,other) && !reserved.includes(other)))) break
            if (placement.roomy && !fitsLabel(frame[0]!)) placement.roomy = false
            swept.push(...frame)
            limit = next
          }
          return limit
        }
        placement.start = extend(-1)
        placement.end = extend(1)
        occupied.push(...swept)
      })
      return true
    }
    // Reserve every valid old position before a newcomer can take one.
    const old = previous.get(id)
    if (old !== undefined && runs.some(run => old >= run[0]!.distance && old <= run.at(-1)!.distance &&
        place(at(run, old), run))) continue
    pending.push(() => {
      // Measure progress between the first and last clear leader positions.
      // The smaller companion footprint can reach farther into either gate.
      const samples = leg ? runs.flat() : []
      const first = samples.find(s => clear(s.box))?.distance ?? 0
      const last = samples.findLast(s => clear(s.box))?.distance ?? 100
      const ideal = leg ? first + (last - first) * checkpoint : 16 + 68 * checkpoint
      const candidates = runs.flatMap(run => {
        const start = run[0]!.distance, end = run.at(-1)!.distance
        // Preserve 16–84% on open roads and compress the journey at obstructed gates.
        const from = Math.max(start, 16), to = Math.min(end, 84)
        const target = leg ? Math.max(start, Math.min(end, ideal))
          : from < to ? from + (to - from) * checkpoint : start + (end - start) * checkpoint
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
  for (const walk of walks) walk()
  return result
}
