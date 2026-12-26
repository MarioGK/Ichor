/** Place the floating button without covering the selected words. */
import type { RectBox } from "../cite.tsx"

/** Computes a floating button position near the end of the selection, inside the viewport and never overlapping selected words. */
export function placeFloatButton(
  selRect: RectBox,
  endRect: RectBox,
  clientRects: readonly RectBox[],
  btnW: number,
  btnH: number,
  vw: number,
  vh: number,
): { left: number; top: number } {
  const M = 8
  const G = 8
  const overlaps = (x: number, y: number) => {
    const r = { left: x, top: y, right: x + btnW, bottom: y + btnH }
    for (const cr of clientRects) {
      if (cr.width <= 0 || cr.height <= 0) continue
      if (!(r.right <= cr.left + 1 || r.left >= cr.right - 1 || r.bottom <= cr.top + 1 || r.top >= cr.bottom - 1)) {
        return true
      }
    }
    return false
  }
  const inView = (x: number, y: number) => x >= M && y >= M && x + btnW <= vw - M && y + btnH <= vh - M
  const clampX = (x: number) => Math.max(M, Math.min(vw - btnW - M, x))
  const clampY = (y: number) => Math.max(M, Math.min(vh - btnH - M, y))

  const candidates: [number, number][] = [
    [clampX(endRect.right - btnW), endRect.bottom + G],
    [clampX(endRect.right), endRect.bottom + G],
    [clampX(selRect.right - btnW), selRect.bottom + G],
    [clampX(endRect.right - btnW), selRect.top - btnH - G],
    [clampX(selRect.left), selRect.top - btnH - G],
    [endRect.right + G, clampY(endRect.top)],
    [selRect.left - btnW - G, clampY(selRect.top)],
  ]
  for (const [x, y] of candidates) {
    if (inView(x, y) && !overlaps(x, y)) return { left: Math.round(x), top: Math.round(y) }
  }
  const below = selRect.bottom + G
  const above = selRect.top - btnH - G
  const top = below + btnH <= vh - M ? below : above >= M ? above : clampY(below)
  return { left: Math.round(clampX(endRect.right - btnW)), top: Math.round(top) }
}
