import { clamp } from "./scenes.ts"
import { writingRects } from "./places.ts"

/** Skip whole controls, but leave decorative sigils in news and chat available. */
const controls = 'button:not(.nw-row-main), a[href]:not(.gb-win-item, .gchat-qrow-hit, .gchat-qcard-hit), .gchat-qrow-main, .gchat-qrow-end, summary, input, textarea, select, [contenteditable], [role="button"], [role="tab"], [role="menu"], [role="dialog"], nav, .tabbar, .mn-phonebar, .effect-offer, .gb-row-main, .gb-win-body, .nw-row-body, .write'

const SKIP_ELEMENTS = "script, style, [hidden], .effect-scene, .impact-overlay, .quest-reaction-overlay"
const PRUNE_OFFSCREEN = "[data-quest], [data-news-quest], [data-leader], .gb-topbar, .gb-head, .gb-section-head, .gchat-item, .gb-col-main, .gb-col-side, .rail, .chatpane, nav, ul, ol"

export function cardMasks(clip: DOMRect, preview?: HTMLElement, boardCard?: HTMLElement) {
  const masks = writingRects()
  const catalogue = preview?.closest(".fx-page")
  const range = document.createRange()
  const overlaps = (r: DOMRect) => r.width && r.height && r.right > clip.left && r.left < clip.right
    && r.bottom > clip.top && r.top < clip.bottom
  function visit(el: Element): void {
    // The preview canvas is clipped to the opaque sticky stage. Catalogue
    // buttons scrolling behind it must not erase the scene. Keep masks for
    // the miniature itself and for navigation and overlays outside the page.
    if (el === catalogue && preview && el !== preview) return visit(preview)
    if (el instanceof SVGElement || el.matches(SKIP_ELEMENTS)) return
    const r = el.getBoundingClientRect()
    if (!overlaps(r) && el.matches(PRUNE_OFFSCREEN)) return
    // A board impact already excludes other cards in full. Measure each
    // neighbour once, without walking every button and line inside it.
    if ((boardCard && el.matches(".gb-row, .gb-win-item") && !el.contains(boardCard)) || el.matches(controls)) {
      if (overlaps(r)) masks.push(r)
      return
    }

    // Measuring descendants of closed disclosures can force layout of invisible
    // priority buttons at coordinates occupied by the board underneath.
    if (el.matches("details:not([open])")) {
      const summary = el.querySelector(":scope > summary")
      if (summary) visit(summary)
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
export function clearPosition(rect: DOMRect, clip: DOMRect, masks: DOMRect[], w: number, h: number, centered = false, gap = 4) {
  const left = clip.left + 4, right = clip.right - w - 4
  const top = clip.top + 4, bottom = clip.bottom - h - 4
  if (right < left || bottom < top) return
  const x = clamp(rect.left + (rect.width - w) / 2, left, right)
  const y = clamp(centered ? rect.top + (rect.height - h) / 2 : rect.bottom + 6, top, bottom)
  const rows = [y, rect.top - h - 6, top, bottom]
  for (const m of masks) rows.push(m.bottom + gap + 1, m.top - h - gap - 1)
  let best: { x: number; y: number; distance: number } | undefined
  for (const row of rows) {
    if (row < top || row > bottom) continue
    const dy = Math.abs(row - y)
    if (best && dy >= best.distance) continue
    const hits = masks.filter(m => row < m.bottom + gap && row + h > m.top - gap)
    const cols = [x]
    for (const m of hits) cols.push(m.left - w - gap - 1, m.right + gap + 1)
    for (const col of cols) {
      if (col < left || col > right) continue
      const distance = Math.abs(col - x) + dy
      if (best && distance >= best.distance) continue
      if (hits.some(m => col < m.right + gap && col + w > m.left - gap)) continue
      best = { x: col, y: row, distance }
      if (!distance) return best
    }
  }
  return best
}
