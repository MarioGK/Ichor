/** Target lookup, visibility checks, landmark extraction, and writing-area masks. */
import type { Landmarks, MomentDetail, Place, Point } from "./types.ts"

/** Visible rectangle and clipped visible area of an element inside viewport and scrolling ancestors. */
export function visibleBox(el: Element | null | undefined): { rect: DOMRect; area: number } | null {
  if (!el || !el.isConnected) return null
  if (typeof el.checkVisibility === "function" && !el.checkVisibility({ visibilityProperty: true })) return null
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  let left = Math.max(0, r.left)
  let right = Math.min(innerWidth, r.right)
  let top = Math.max(0, r.top)
  let bottom = Math.min(innerHeight, r.bottom)
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const cs = getComputedStyle(p)
    const clipX = cs.overflowX !== "visible"
    const clipY = cs.overflowY !== "visible"
    if (!clipX && !clipY) continue
    const f = p.getBoundingClientRect()
    if (clipX) {
      left = Math.max(left, f.left)
      right = Math.min(right, f.right)
    }
    if (clipY) {
      top = Math.max(top, f.top)
      bottom = Math.min(bottom, f.bottom)
    }
  }
  const w = right - left
  const h = bottom - top
  if (w < Math.min(r.width * 0.4, 80) || h < Math.min(r.height * 0.35, 72)) return null
  return { rect: r, area: w * h }
}

export function seen(el: Element | null | undefined): DOMRect | null {
  return visibleBox(el)?.rect ?? null
}

function largestVisible(selector: string): Element | null {
  let best: Element | null = null
  let bestArea = 0
  for (const el of document.querySelectorAll(selector)) {
    const v = visibleBox(el)
    if (v && v.area > bestArea) {
      best = el
      bestArea = v.area
    }
  }
  return best
}

function escapeAttr(v: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(v) : v.replace(/["\\]/g, "\\$&")
}

export function questElement(id: string | undefined): Element | null {
  if (!id) return null
  return largestVisible(`[data-quest="${escapeAttr(id)}"]`)
}

export function leaderElement(id: string | undefined): Element | null {
  if (!id) return null
  return largestVisible(`[data-leader="${escapeAttr(id)}"]`)
}

export function findPlace(detail: MomentDetail): Place | null {
  if (detail.sample) {
    const el = detail.sample
    return seen(el) ? { find: () => (el.isConnected ? el : null), sample: true } : null
  }
  if (detail.name === "level") {
    const lEl = leaderElement(detail.leaderId)
    if (lEl) return { find: () => (lEl.isConnected ? lEl : null) }
    const qEl = questElement(detail.questId)
    if (qEl) return { find: () => (qEl.isConnected ? qEl : null) }
    return null
  }
  if (detail.questIds?.length) {
    for (const id of detail.questIds) {
      const el = questElement(id)
      if (el) return { find: () => (el.isConnected ? el : null) }
    }
  }
  const el = questElement(detail.questId)
  if (el) return { find: () => (el.isConnected ? el : null) }
  return null
}

/** Middle-of-page fallback used only when a delivered quest has no visible card. */
export function middlePlace(): Place {
  return {
    find: () => document.querySelector("main") ?? document.body,
    middle: true,
  }
}

/** Reads the Leader's sigil from `.face` inside the card (img src, Quest 2 svg <image> href, or inline svg as data: URL). */
export function extractSigil(el: Element | null): string | undefined {
  if (!el) return undefined
  const face = el.querySelector(".face")
  if (!face || face.classList.contains("nobody")) return undefined
  if (face instanceof HTMLImageElement && face.src) return face.src
  const img = face.querySelector("img")
  if (img?.src) return img.src
  const svg = face instanceof SVGSVGElement ? face : face.querySelector("svg")
  if (svg) {
    // Vacant leader placeholder has a dashed shield frame: no Leader sigil to draw.
    if (svg.querySelector("path[stroke-dasharray]")) return undefined
    // Quest 2 <Face> embeds the sigil as an SVG <image href="...">; data:image/svg+xml blocks subresources, so use its href directly.
    const svgImg = svg.querySelector("image")
    if (svgImg) {
      const href = svgImg.getAttribute("href") ?? svgImg.getAttribute("xlink:href") ?? svgImg.href?.baseVal
      if (href && !/00-vacant/i.test(href)) return href
      return undefined
    }
    try {
      let xml = new XMLSerializer().serializeToString(svg)
      if (!xml.includes("http://www.w3.org/2000/svg")) {
        xml = xml.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"')
      }
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`
    } catch {
      return undefined
    }
  }
  return undefined
}

/** Converts DOM landmarks inside a card into stage-local coordinates around `mid` scaled by `k`. */
export function readLandmarks(
  el: Element | null,
  rect: DOMRect,
  k: number,
  mid: Point,
  up: number,
  taskN?: number,
): Landmarks {
  const local = (r: DOMRect): Point => [(r.left + r.width / 2 - mid[0]) / k, (r.top + r.height / 2 - mid[1]) / k]
  const halfW = rect.width / 2 / k
  const fallbackStart: Point = [-halfW * 0.72, up]
  const fallbackEnd: Point = [halfW * 0.72, up]

  let wayStart: Point = fallbackStart
  let wayEnd: Point = fallbackEnd
  let task: Point | undefined
  let goal: Point = [0, up]
  let seal: [number, number, number] = [0, up, 28]

  if (el) {
    const wayEl = el.querySelector("[data-way]")
    if (wayEl) {
      const wr = wayEl.getBoundingClientRect()
      if (wr.width > 0 && wr.height > 0) {
        const wy = (wr.top + wr.height / 2 - mid[1]) / k
        wayStart = [(wr.left + Math.min(18, wr.width * 0.08) - mid[0]) / k, wy]
        wayEnd = [(wr.right - Math.min(18, wr.width * 0.08) - mid[0]) / k, wy]
      }
    }
    if (taskN !== undefined) {
      const tEl = el.querySelector(`[data-n="${escapeAttr(String(taskN))}"]`)
      if (tEl) {
        const tr = tEl.getBoundingClientRect()
        if (tr.width > 0 && tr.height > 0) task = local(tr)
      }
    }
    const gEl = el.querySelector("[data-goal]")
    if (gEl) {
      const gr = gEl.getBoundingClientRect()
      if (gr.width > 0 && gr.height > 0) {
        goal = local(gr)
        seal = [goal[0], goal[1], Math.max(14, Math.min(34, (Math.min(gr.width, gr.height) * 0.45) / k))]
      }
    }
  }

  return {
    wayStart,
    wayEnd,
    task,
    goal,
    seal,
    sigilUrl: extractSigil(el),
  }
}

/** Rectangles of writing areas that the effect canvas must never cover. */
export function writingRects(): DOMRect[] {
  const rects: DOMRect[] = []
  const added = new Set<Element>()
  // Always exclude visible chat composer boxes (`.write` and its enclosing form if any).
  for (const w of document.querySelectorAll(".write")) {
    const box = w.closest("form") ?? w
    if (added.has(box)) continue
    const r = box.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) {
      added.add(box)
      rects.push(r)
    }
  }
  // Exclude any focused text input/textarea/select/contenteditable and its enclosing `.write` or `form`.
  const active = document.activeElement
  if (active instanceof Element) {
    const field = active.closest(
      'input:not([type="checkbox"], [type="radio"], [type="range"], [type="button"], [type="submit"]), textarea, select, [contenteditable="true"], [contenteditable=""]',
    )
    if (field) {
      const box = field.closest(".write, form") ?? field
      if (!added.has(box)) {
        const r = box.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) rects.push(r)
      }
    }
  }
  return rects
}
