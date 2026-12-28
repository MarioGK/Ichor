import { clearPosition } from "./stage-space.ts"
import type { RectLike } from "./impact.ts"

/** Keep the entire painted footprint near its anchor, including wing tips and recoil. */
export function ribbonSpace(clip: RectLike, masks: DOMRect[] | undefined, x: number, y: number,
  width: number, height: number, reach: number, scales = [1, .9, .8]) {
  // Direct painter previews have no neighbouring cards.
  if (!masks) return { x, y, scale: 1 }
  const top = Math.max(clip.top, y - reach - height / 2)
  const bottom = Math.min(clip.bottom, y + reach + height / 2)
  if (bottom <= top) return
  const bounds = new DOMRect(clip.left, top, clip.width, bottom - top)
  const nearby = masks.filter(m => m.right >= clip.left && m.left <= clip.right && m.bottom >= top - 4 && m.top <= bottom + 4)
  const anchor = new DOMRect(x, y, 0, 0)
  for (const scale of scales) {
    const w = Math.ceil(width * scale), h = Math.ceil(height * scale)
    const pos = clearPosition(anchor, bounds, nearby, w, h, true, 2.5)
    if (pos && Math.abs(pos.y + h / 2 - y) <= reach) {
      return { x: pos.x + w / 2, y: pos.y + h / 2, scale }
    }
  }
}
