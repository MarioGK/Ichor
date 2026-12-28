import type { MomentDetail } from "./types.ts"

// The first dynamic import can finish after React has removed the thin bar.
// Keep the measured height with this event only, never with a reused quest ID.
const heights = new WeakMap<NonNullable<MomentDetail["impact"]>, number>()
export function captureChatDeparture(detail: MomentDetail) {
  if (!detail.questId || !detail.impact?.confirmedLive) return
  const bar = document.querySelector(`.gchat-qrow[data-quest="${CSS.escape(detail.questId)}"] .gchat-thin-bar`)
  const rect = bar?.getBoundingClientRect()
  if (rect?.height && rect.width && rect.bottom > 0 && rect.top < innerHeight) heights.set(detail.impact, rect.height)
}
export const departureHeight = (detail: MomentDetail) => detail.impact && heights.get(detail.impact)
