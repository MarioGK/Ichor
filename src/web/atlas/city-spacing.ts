import type { Box, CityLayout } from "./cities.ts"

/** Measure cards and distribute spare row height first. Extra land belongs
 * between slots, never inside a card or in the scale used to measure it. */
export function gridSpacing(plan: { gapX: number; gapY: number; zTarget: number; size: string }) {
  const gap = Math.ceil((plan.size === "normal" ? 48 : 32) / plan.zTarget)
  return { gapX: Math.max(plan.gapX, gap), gapY: Math.max(plan.gapY, gap) }
}

function clearance(a: Box, b: Box) {
  return Math.hypot(Math.max(0, a.x - b.x - b.w, b.x - a.x - a.w),
    Math.max(0, a.y - b.y - b.h, b.y - a.y - a.h))
}

/** The slot search has already found a whole-map fit at the largest usable
 * art size. Spread those sites into the margins without repeating the size
 * search. Move the combined footprint with its label so road bends see the
 * final obstacles. The sun and Citadel are fixed at the front of the list. */
export function spreadSites(cities: CityLayout[], used: Box[], width: number, height: number, ground: number) {
  if (cities.length < 2) return
  const home = used[1]!
  const cx = home.x + home.w / 2, cy = home.y + home.h / 2
  for (const [i, city] of cities.entries()) {
    const foot = used[i + 2]!
    const dx = Math.round((foot.x + foot.w / 2 - cx) * .22)
    const dy = Math.round((foot.y + foot.h / 2 - cy) * .22)
    // Leave a strip of ground for the northern gates and their approaches.
    const top = Math.min(foot.y, Math.max(5, ground + 18 - city.art.h))
    const x = dx < 0 ? Math.max(Math.min(12, foot.x), foot.x + dx)
      : Math.min(Math.max(width - foot.w - 12, foot.x), foot.x + dx)
    const y = Math.max(top, Math.min(height - foot.h - 3, foot.y + dy))
    // A blocked vertical move need not prevent a horizontal one. Protect
    // narrow corridors and keep at least a road's width in wider gaps.
    for (const next of [{ ...foot, x, y }, { ...foot, x }, { ...foot, y }]) {
      if (used.some(b => b !== foot && clearance(next, b) < Math.min(36, clearance(foot, b)))) continue
      city.box.x += next.x - foot.x
      city.box.y += next.y - foot.y
      Object.assign(foot, next)
      break
    }
  }
}
