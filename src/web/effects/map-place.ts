import { visibleBox, writingRects, type VisibleBox } from "./places.ts"
import { reducedMotion } from "./prefs.ts"
import type { MomentDetail, Place } from "./types.ts"

type Frame = NonNullable<ReturnType<NonNullable<Place["map"]>>>
type Edge = NonNullable<Frame["edge"]>

function atlas(project?: string) {
  if (typeof document === "undefined" || document.hidden) return null
  for (const root of document.querySelectorAll<HTMLElement>("main.atlas[data-project]")) {
    if (project !== undefined && root.dataset.project !== project) continue
    if (root.closest('[hidden], [inert], [aria-hidden="true"], [data-hidden="true"]')) continue
    if (root.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) continue
    const pane = root.querySelector<HTMLElement>(".atlas-stage, .atlas-city-scroll")
    if (!pane || pane.closest('[data-hidden="true"]')) continue
    const box = visibleBox(pane)
    if (box) return { root, pane, box }
  }
  return null
}

export function mapOpen(project?: string): boolean {
  return !!atlas(project)
}

/** The live quest can arrive before React has mounted its card. */
export function mapCityLeaders() {
  const city = atlas()?.pane.closest<HTMLElement>(".atlas-city-view")
  return city ? new Set(city.dataset.leaders?.split(" ")) : null
}

function targets(detail: MomentDetail, list: boolean) {
  const selectors: string[] = []
  if (!list && detail.name === "level" && detail.leaderId) {
    selectors.push(`.atlas-city[data-leaders~="${CSS.escape(detail.leaderId)}"]`)
  }
  const ids = detail.questIds?.length ? detail.questIds : [detail.questId]
  for (const id of ids) {
    if (!id) continue
    const value = `"${CSS.escape(id)}"`
    if (list) {
      selectors.push(`.atlas-city-card[data-place=${value}]`)
    } else {
      selectors.push(`[data-holds~=${value}], [data-members~=${value}]`)
    }
  }
  if (list) {
    for (const id of ids) {
      if (id) selectors.push(`.atlas-city-delivered[aria-expanded="false"][data-members~="${CSS.escape(id)}"]`)
    }
  }
  return selectors
}

function intersect(a: DOMRect, b: DOMRect) {
  const x = Math.max(a.left, b.left), y = Math.max(a.top, b.top)
  const w = Math.min(a.right, b.right) - x, h = Math.min(a.bottom, b.bottom) - y
  return w > 0 && h > 0 ? new DOMRect(x, y, w, h) : null
}

function viewport(pane: HTMLElement, root: HTMLElement, box: VisibleBox, masks: DOMRect[]) {
  const { rect, visible } = box
  const vv = window.visualViewport
  const screen = vv ? new DOMRect(vv.offsetLeft, vv.offsetTop, vv.width, vv.height) : visible
  const client = new DOMRect(rect.x + pane.clientLeft, rect.y + pane.clientTop, pane.clientWidth, pane.clientHeight)
  const inside = intersect(visible, client)
  const clip = inside && intersect(inside, screen)
  if (!clip) return null
  for (const el of root.querySelectorAll(".atlas-controls, .atlas-size, .atlas-sheet, .atlas-empty-note, .atlas-journey, .atlas-party-detail, .atlas-wait-toggle, .atlas-waits, .atlas-city-back, .atlas-needs, .atlas-focus, .atlas-reply, nav")) {
    const r = el.getBoundingClientRect()
    if (r.width && r.height) masks.push(r)
  }
  for (const r of masks) {
    if (r.left <= clip.left + 1 && r.right >= clip.right - 1 && r.bottom >= clip.bottom - 1) {
      clip.height = Math.min(clip.height, r.top - clip.top)
    }
  }
  return clip.width >= 16 && clip.height >= 16 ? clip : null
}

// The camera changes every frame. The label boxes change only when Atlas lays out the world.
function worldMasks() {
  let previous: string | undefined
  let labels: [number, number, number, number][] = []
  return (world: HTMLElement, clip: DOMRect, masks: DOMRect[]) => {
    const source = world.dataset.labels
    if (source !== previous) {
      previous = source
      labels = JSON.parse(source || "[]")
    }
    const bounds = world.getBoundingClientRect()
    const zoom = bounds.width / world.offsetWidth
    for (const [x, y, w, h] of labels) {
      const r = new DOMRect(bounds.x + zoom * x, bounds.y + zoom * y, zoom * w, zoom * h)
      if (intersect(clip, r)) masks.push(r)
    }
  }
}

// Leave the sigil column of just this card clear. Beside and above it there may
// be other columns, headings, wait controls or a disclosure.
function cardMasks(card: Element, clip: DOMRect, masks: DOMRect[]) {
  const r = card.getBoundingClientRect()
  const copy = card.querySelector(".atlas-city-copy")?.getBoundingClientRect()
  if (copy) masks.push(copy)
  for (const cover of [
    new DOMRect(clip.left, clip.top, clip.width, Math.max(0, r.top - clip.top)),
    new DOMRect(clip.left, r.bottom, clip.width, Math.max(0, clip.bottom - r.bottom)),
    new DOMRect(clip.left, clip.top, Math.max(0, r.left - clip.left), clip.height),
    new DOMRect(copy?.left ?? r.right, clip.top, Math.max(0, clip.right - (copy?.left ?? r.right)), clip.height),
  ]) {
    if (cover.width && cover.height) masks.push(cover)
  }
  // Leave the same five-pixel clearance on both sides that mapWords uses.
  return Math.max(1, Math.floor((copy?.left ?? r.right) - r.left - 10))
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

// Project onto the nearest free segment of the edge. A hidden delivery lies
// below the list, even when the disclosure itself is in view.
function edgeFrame(rect: DOMRect, clip: DOMRect, masks: DOMRect[], list: boolean, folded: boolean): Frame | null {
  const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2
  const dx = x - clamp(x, clip.left, clip.right), dy = y - clamp(y, clip.top, clip.bottom)
  const horizontal = list || Math.abs(dy) >= Math.abs(dx)
  const edge: Edge = horizontal
    ? (folded || dy >= 0 ? "bottom" : "top")
    : (dx < 0 ? "left" : "right")
  const fixed = edge === "top" ? clip.top : edge === "bottom" ? clip.bottom - 12
    : edge === "left" ? clip.left : clip.right - 12
  const lo = horizontal ? clip.left : clip.top
  const hi = (horizontal ? clip.right : clip.bottom) - 12
  const ideal = list ? lo + 2 : (horizontal ? x : y) - 6
  const candidates = [clamp(ideal, lo, hi), lo, hi]
  for (const r of masks) {
    candidates.push((horizontal ? r.left : r.top) - 12, horizontal ? r.right : r.bottom)
  }
  for (const pos of candidates.sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal))) {
    if (pos < lo || pos > hi) continue
    const glow = new DOMRect(horizontal ? pos : fixed, horizontal ? fixed : pos, 12, 12)
    if (!masks.some(m => intersect(m, glow))) return { rect: glow, visible: glow, clip, edge, masks }
  }
  return null
}

export function mapPlace(detail: MomentDetail): Place | null {
  if (detail.sample) return null
  const root = atlas(detail.project)?.root
  if (!root) return null
  const list = root.dataset.inCity === "true"
  const selectors = targets(detail, list)
  const labels = worldMasks()
  const project = root.dataset.project
  let target: Element | null = null
  let selector = ""
  function locate() {
    const current = atlas(project)
    if (!current || list !== current.pane.classList.contains("atlas-city-scroll")) return null
    const { pane } = current
    // The citadel stays mounted when a Leader takes a quest. Recheck membership
    // even when React has kept the exact same button.
    if (!target || !pane.contains(target) || !target.matches(selector)) {
      target = null
      for (selector of selectors) {
        target = pane.querySelector(selector)
        if (target) break
      }
    }
    return target ? { ...current, el: target } : null
  }
  if (!locate()) return null
  return {
    small: true,
    find: () => locate()?.el ?? null,
    map() {
      const found = locate()
      if (!found) return null
      const { root, pane, box, el } = found
      const folded = el.classList.contains("atlas-city-delivered")
      const art = folded ? el : el.querySelector(".atlas-city-frame, .atlas-citadel-frame, .atlas-sheet-sigil")
      if (!art || art.checkVisibility?.({ visibilityProperty: true }) === false) return null
      const rect = art.getBoundingClientRect()
      if (!rect.width || !rect.height) return null
      const masks = writingRects()
      const clip = viewport(pane, root, box, masks)
      if (!clip) return null
      const world = el.closest<HTMLElement>(".atlas-world")
      if (world) labels(world, clip, masks)
      const visible = intersect(rect, clip)
      if (folded || !visible || visible.width < 16 || visible.height < 16) {
        // The list has a 16px gutter, clear even beside the Delivered button.
        if (list) masks.push(new DOMRect(clip.left + 16, clip.top, clip.width - 16, clip.height))
        const frame = edgeFrame(rect, clip, masks, list, folded)
        // Only the caption may leave the list. Keep the glow on its original edge.
        if (frame && list && reducedMotion()) {
          const back = visibleBox(root.querySelector(".atlas-city-back"))?.visible
          if (back && back.bottom <= clip.top) {
            // The city title and counts can share World's row in the compact header.
            for (const label of root.querySelectorAll(".atlas-city-head > :not(.atlas-city-back)")) {
              masks.push(label.getBoundingClientRect())
            }
            const left = Math.max(clip.left, back.right)
            frame.wordsClip = new DOMRect(left, back.top, Math.max(0, clip.right - left), back.height)
          }
        }
        return frame
      }
      const frame: Frame = { rect, visible, clip, masks }
      if (list) frame.wordsWidth = cardMasks(el, clip, masks)
      if (world && detail.name === "delivered" && art.classList.contains("atlas-city-frame")) {
        const home = world.querySelector(".atlas-citadel-frame")?.getBoundingClientRect()
        if (home?.width && home.height) {
          const x = home.left + home.width / 2, y = home.top + home.height / 2
          if (x >= clip.left && x <= clip.right && y >= clip.top && y <= clip.bottom) frame.citadel = [x, y]
        }
      }
      return frame
    },
  }
}

/** A quest may have left the map since the event. Use a clear edge on this same map. */
export function mapReplayFallback(project?: string): Place {
  const labels = worldMasks()
  return {
    small: true,
    find: () => atlas(project)?.pane ?? null,
    map() {
      const current = atlas(project)
      if (!current) return null
      const { pane, root, box } = current
      const masks = writingRects()
      const clip = viewport(pane, root, box, masks)
      if (!clip) return null
      const world = pane.querySelector<HTMLElement>(".atlas-world")
      if (world) labels(world, clip, masks)
      return edgeFrame(clip, clip, masks, !world, true)
    },
  }
}
