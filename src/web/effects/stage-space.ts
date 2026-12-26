import { mapWords } from "./map-stage.ts"
import { writingRects } from "./places.ts"

/** Skip whole controls, but leave the news button's decorative sigil available. */
const controls = 'button:not(.nw-row-main), a[href]:not(.gb-win-item), summary, input, textarea, select, [contenteditable], [role="button"], [role="tab"], [role="menu"], [role="dialog"], nav, .tabbar, .gb-row-main, .gb-win-body, .nw-row-body, .write'

export function cardMasks(clip: DOMRect, target: Element | null) {
  const masks = writingRects()
  const range = document.createRange()
  const overlaps = (r: DOMRect) => r.width && r.height && r.right > clip.left && r.left < clip.right
    && r.bottom > clip.top && r.top < clip.bottom
  function visit(el: Element) {
    if (el instanceof SVGElement || el.matches("script, style, [hidden]")) return
    const r = el.getBoundingClientRect()
    if (!overlaps(r) && el.matches("[data-quest], [data-news-quest], [data-leader], [data-city]")) return
    if (el.matches(controls) && !(el === target && el.matches("[data-city], [data-place]"))) {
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
    const pt = mapWords(visible, visible, nearby, size, size, true)
    if (pt) return new DOMRect(pt.x, pt.y, size, size)
  }
}
