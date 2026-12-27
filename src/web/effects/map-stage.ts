import { clamp, halo } from "./scenes.ts"
import type { MomentDetail, Place } from "./types.ts"

export type MapBox = NonNullable<ReturnType<NonNullable<Place["map"]>>>

export const bloom = (d: MomentDetail) => d.name === "delivered" || d.name === "live"

function priority(d: MomentDetail) {
  if (bloom(d)) return 4
  if (d.name === "asks") return 3
  if (d.name === "stuck") return 2
  return d.name === "level" || d.name === "streak" || d.name === "posted" ? 1 : 0
}

/** The queue has just one waiting slot on the map, even before its first frame. */
export function combineMap(a: MomentDetail, b: MomentDetail): MomentDetail {
  if (!bloom(a) || !bloom(b)) return priority(a) > priority(b) ? a : b
  const ids = (d: MomentDetail) => d.questIds ?? (d.questId ? [d.questId] : [])
  const questIds = [...new Set([...ids(a), ...ids(b)])]
  const report = (a.report === true && b.report === true) || undefined
  return {
    ...a,
    questIds,
    count: Math.max(questIds.length, (a.count ?? 1) + (b.count ?? 1)),
    ended: Math.max(a.ended ?? 0, b.ended ?? 0),
    report,
    ...(a.report && !report ? { stateLabel: undefined } : {}),
    silent: a.silent && b.silent,
  }
}

export function volume(d: MomentDetail, place: Place) {
  if (place.map) return bloom(d) ? 0.8 : 0.42
  return place.small ? 0.65 : 1
}

/** Keep the same animation timeline, including all its beats, in a shorter interval. */
export function mapDuration(d: MomentDetail, length: number, edge?: MapBox["edge"]) {
  if (edge) return 1.05
  if (bloom(d) || d.name === "posted") return length
  return Math.min(length, priority(d) ? 1.75 : 1.32)
}

/** Spend the middle of a compressed scene near its authored still frame. */
export function mapTime(progress: number, length: number, still: number) {
  const t = clamp(progress)
  const delta = Math.min(0.09, still / 2, (length - still) / 2)
  if (t < 0.34) return (still - delta) * t / 0.34
  if (t < 0.66) return still + delta * (t - 0.5) / 0.16
  return still + delta + (length - still - delta) * (t - 0.66) / 0.34
}

export function edgeRect({ rect, clip, edge }: MapBox) {
  const x = edge === "left" ? clip.left : edge === "right" ? clip.right
    : clamp(rect.left + rect.width / 2, clip.left, clip.right)
  const y = edge === "top" ? clip.top : edge === "bottom" ? clip.bottom
    : clamp(rect.top + rect.height / 2, clip.top, clip.bottom)
  const inset = Math.min(8, clip.width / 2, clip.height / 2)
  return new DOMRect(clamp(x, clip.left + inset, clip.right - inset) - 48,
    clamp(y, clip.top + inset, clip.bottom - inset) - 48, 96, 96)
}

export function glow(c: CanvasRenderingContext2D, edge: MapBox["edge"], d: MomentDetail, alpha: number) {
  c.globalAlpha = alpha
  if (edge === "left" || edge === "right") c.rotate(Math.PI / 2)
  c.scale(1, 0.38)
  halo(c, 0, 0, 44, d.name === "asks" ? "rgba(242,182,50,.9)" : "rgba(255,44,68,.88)")
}

/** Try beside the artwork first, then along the nearest free row within the map. */
export function mapWords(rect: DOMRect, clip: DOMRect, masks: DOMRect[], w: number, h: number, centered = false) {
  const left = clip.left + 4, right = clip.right - w - 4
  const top = clip.top + 4, bottom = clip.bottom - h - 4
  if (right < left || bottom < top) return
  const x = clamp(rect.left + (rect.width - w) / 2, left, right)
  const y = clamp(centered ? rect.top + (rect.height - h) / 2 : rect.bottom + 6, top, bottom)
  const rows = [y, rect.top - h - 6, top, bottom]
  for (const m of masks) rows.push(m.bottom + 5, m.top - h - 5)
  let best: { x: number; y: number; distance: number } | undefined
  for (const row of rows) {
    if (row < top || row > bottom) continue
    const dy = Math.abs(row - y)
    if (best && dy >= best.distance) continue
    const hits = masks.filter(m => row < m.bottom + 4 && row + h > m.top - 4)
    const cols = [x]
    for (const m of hits) cols.push(m.left - w - 5, m.right + 5)
    for (const col of cols) {
      if (col < left || col > right) continue
      const distance = Math.abs(col - x) + dy
      if (best && distance >= best.distance) continue
      if (hits.some(m => col < m.right + 4 && col + w > m.left - 4)) continue
      best = { x: col, y: row, distance }
      if (!distance) return best
    }
  }
  return best
}
