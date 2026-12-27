import { clamp } from "./scenes.ts"
import { writingRects } from "./places.ts"

/** Skip whole controls, but leave decorative sigils in news and chat available. */
const controls = 'button:not(.nw-row-main), a[href]:not(.gb-win-item, .gchat-qrow-hit, .gchat-qcard-hit), .gchat-qrow-main, .gchat-qrow-end, summary, input, textarea, select, [contenteditable], [role="button"], [role="tab"], [role="menu"], [role="dialog"], nav, .tabbar, .mn-phonebar, .gb-row-main, .gb-win-body, .nw-row-body, .write'

export function cardMasks(clip: DOMRect) {
  const masks = writingRects()
  const range = document.createRange()
  const overlaps = (r: DOMRect) => r.width && r.height && r.right > clip.left && r.left < clip.right
    && r.bottom > clip.top && r.top < clip.bottom
  function visit(el: Element) {
    if (el instanceof SVGElement || el.matches("script, style, [hidden]")) return
    const r = el.getBoundingClientRect()
    if (!overlaps(r) && el.matches("[data-quest], [data-news-quest], [data-leader]")) return
    if (el.matches(controls)) {
      if (overlaps(r)) masks.push(r)
      return
    }

    for (const child of el.childNodes) {
      if (child instanceof Element) visit(child)
      else if (child.nodeType === Node.TEXT_NODE && child.textContent?.trim() && overlaps(r)) {
        range.selectNodeContents(child)
        for (const line of range.getClientRects()) if (overlaps(line)) masks.push(line)
      }
    }
  }
  visit(document.body)
  return masks
}

/** Prefer the largest clear crest near the visible centre, down to a small row sigil. */
export function focalSpace(visible: DOMRect, masks: DOMRect[], limit: number) {
  const nearby = masks.filter(m => m.right >= visible.left && m.left <= visible.right && m.bottom >= visible.top && m.top <= visible.bottom)
  const max = Math.floor(Math.min(visible.width - 8, visible.height - 8, limit))
  for (const size of [max, 104, 76, 52, 36, 24, 16]) {
    if (size > max || size < 16) continue
    const pt = clearPosition(visible, visible, nearby, size, size, true)
    if (pt) return new DOMRect(pt.x, pt.y, size, size)
  }
}

/** Find the closest clear space inside the visible pane. */
export function clearPosition(rect: DOMRect, clip: DOMRect, masks: DOMRect[], w: number, h: number, centered = false) {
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
