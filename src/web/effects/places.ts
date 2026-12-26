/** Target lookup, visibility checks, landmark extraction, and writing-area masks. */
import type { Landmarks, MomentDetail, Place, Point } from "./types.ts"

export type VisibleBox = {
  rect: DOMRect
  visible: DOMRect
  clip: DOMRect
  area: number
}

/** Visible rectangle, clipped card rectangle, and scroll-area clip box inside viewport and scrolling ancestors. */
export function visibleBox(el: Element | null | undefined): VisibleBox | null {
  if (!el || !el.isConnected) return null
  if (typeof el.checkVisibility === "function" && !el.checkVisibility({ visibilityProperty: true })) return null
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  let clipLeft = 0
  let clipRight = innerWidth
  let clipTop = 0
  let clipBottom = innerHeight
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const cs = getComputedStyle(p)
    const clipX = cs.overflowX !== "visible"
    const clipY = cs.overflowY !== "visible"
    if (!clipX && !clipY) continue
    const f = p.getBoundingClientRect()
    if (clipX) {
      clipLeft = Math.max(clipLeft, f.left)
      clipRight = Math.min(clipRight, f.right)
    }
    if (clipY) {
      clipTop = Math.max(clipTop, f.top)
      clipBottom = Math.min(clipBottom, f.bottom)
    }
  }
  // Never paint over the mobile tab bar, even when the target is a full-pane element.
  const tabbar = document.querySelector(".tabbar")
  if (tabbar) {
    const tr = tabbar.getBoundingClientRect()
    if (tr.width > 0 && tr.height > 0) clipBottom = Math.min(clipBottom, tr.top)
  }
  // On QuestPage, `data-quest` sits on `<main class="questpage">` whose scroll area is `.qp-scroll` inside it.
  if (el.classList.contains("questpage")) {
    const sr = el.querySelector(".qp-scroll")?.getBoundingClientRect()
    const pane = sr && sr.width > 0 && sr.height > 0 ? sr : r
    clipLeft = Math.max(clipLeft, pane.left)
    clipRight = Math.min(clipRight, pane.right)
    clipTop = Math.max(clipTop, pane.top)
    clipBottom = Math.min(clipBottom, pane.bottom)
  }
  const left = Math.max(clipLeft, r.left)
  const right = Math.min(clipRight, r.right)
  const top = Math.max(clipTop, r.top)
  const bottom = Math.min(clipBottom, r.bottom)
  const w = right - left
  const h = bottom - top
  if (w < Math.min(r.width * 0.4, 80) || h < Math.min(r.height * 0.35, 72)) return null
  return {
    rect: r,
    visible: new DOMRect(left, top, w, h),
    clip: new DOMRect(clipLeft, clipTop, Math.max(0, clipRight - clipLeft), Math.max(0, clipBottom - clipTop)),
    area: w * h,
  }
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

export type QuestPlace = { el: Element; small: boolean; city: boolean }

/** Where a quest is seen right now: its card or page, its line of news, its sign or city on the map, else the city of its God. */
export function questPlace(id: string | undefined, project?: string): QuestPlace | null {
  if (id) {
    const card = questElement(id) ?? largestVisible(`[data-news-quest="${escapeAttr(id)}"]`)
    if (card) return { el: card, small: false, city: false }
    const sign = largestVisible(`[data-place="${escapeAttr(id)}"]`)
    if (sign) return { el: sign, small: true, city: false }
    const held = largestVisible(`[data-holds~="${escapeAttr(id)}"]`)
    if (held) return { el: held, small: true, city: true }
  }
  const city = project ? largestVisible(`[data-city="${escapeAttr(project)}"]`) : null
  return city ? { el: city, small: true, city: true } : null
}

/** A city tells what matters for the whole of a God. A single part or a step of a quest is told on the quest. */
const CITY = new Set<MomentDetail["name"]>(["delivered", "live", "streak", "asks", "stuck", "passed", "level"])

// An Atlas city or Citadel holds the working quest itself. On the global
// map, the city represents an entire workspace and only shows major events.
const ATLAS_PROGRESS = new Set<MomentDetail["name"]>(["taken", "task", "vein", "judge"])

export function findPlace(detail: MomentDetail): Place | null {
  if (detail.sample) {
    const el = detail.sample
    return seen(el) ? { find: () => (el.isConnected ? el : null), sample: true } : null
  }
  const look = (): QuestPlace | null => {
    if (detail.name === "level") {
      const l = leaderElement(detail.leaderId)
      if (l) return { el: l, small: false, city: false }
    }
    let best: QuestPlace | null = null
    for (const id of detail.questIds?.length ? detail.questIds : [detail.questId]) {
      const p = questPlace(id, detail.project)
      if (!p) continue
      const atlasProgress = ATLAS_PROGRESS.has(detail.name) && p.el.matches(".atlas-city, .atlas-citadel")
      if ((!p.city || CITY.has(detail.name) || atlasProgress) && (!best || (best.city && !p.city))) best = p
    }
    return best
  }
  const first = look()
  if (!first) return null
  // A card that moves to another group of the board is made anew: the effect goes with it.
  let el = first.el
  return { find: () => (el.isConnected ? el : (el = look()?.el ?? el).isConnected ? el : null), small: first.small }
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
    const startEl = el.querySelector("[data-way-start]")
    if (startEl) {
      const sr = startEl.getBoundingClientRect()
      if (sr.width > 0 && sr.height > 0) wayStart = local(sr)
    }
    if (taskN !== undefined) {
      const tEl = el.querySelector(`[data-n="${escapeAttr(String(taskN))}"]`)
        ?? el.querySelector('[data-step="build"]')
        ?? el.querySelector('[aria-current="step"]')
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
