/**
 * Per-animation geometry, mask, and neighbor cache for canvas impact/reaction loops.
 * Avoids repeating full-DOM `cardMasks()` walks, `getComputedStyle()` ancestor chains,
 * and redundant `canvas.style` writes on every RAF frame while immediately invalidating
 * on scroll, resize, visualViewport changes, focus/input, or structural DOM mutations.
 */
import type { RectLike } from "./impact.ts"
import { cardMasks } from "./stage-space.ts"

const ADJACENT_SELECTOR = ".gb-row,.gb-win-item,.gchat-qrow,.gchat-qcard,.gchat-msg"

export type ImpactFrameCache = {
  /** True when geometry/masks should be re-read on this frame. */
  isDirty: () => boolean
  /** Mark cached geometry stale (e.g. when a scene changes DOM layout). */
  invalidate: () => void
  /** Clear dirty flag after the frame finishes its read pass. */
  commit: () => void
  /** Cached clip rect for `root`; recomputed only when dirty. */
  clip: (resolve: () => RectLike | null) => RectLike | null
  /** Cached protected text/control rects for `clip`; recomputed only when dirty, clip shifts, or boardCard changes. */
  masks: (clip: DOMRect, boardCard?: HTMLElement) => DOMRect[]
  /** Cached adjacent sibling rects inside `pane` excluding `card`. */
  adjacent: (pane: HTMLElement, card: HTMLElement, clip: DOMRect) => DOMRect[]
  /** Cached floating caption rects (`[data-effect-caption]`). */
  captions: () => DOMRect[]
  /** Writes canvas dimensions/position only when they actually changed. */
  syncCanvas: (canvas: HTMLCanvasElement, clip: RectLike) => number
  /** Disconnects all listeners and observers. */
  dispose: () => void
}

function sameRect(a: RectLike | null, b: RectLike | null): boolean {
  if (!a || !b) return a === b
  return Math.abs(a.left - b.left) < 0.5
    && Math.abs(a.top - b.top) < 0.5
    && Math.abs(a.width - b.width) < 0.5
    && Math.abs(a.height - b.height) < 0.5
}

export function createImpactFrameCache(root: HTMLElement, preview?: HTMLElement): ImpactFrameCache {
  let dirty = true
  let cachedClip: RectLike | null = null
  let hasClip = false
  let cachedMasks: DOMRect[] | null = null
  let cachedMasksClip: RectLike | null = null
  let cachedMasksBoardCard: HTMLElement | undefined = undefined
  let cachedAdjacent: DOMRect[] | null = null
  let cachedAdjacentCard: HTMLElement | null = null
  let cachedAdjacentPane: HTMLElement | null = null
  let cachedAdjacentClip: RectLike | null = null
  let cachedCaptions: DOMRect[] | null = null

  let lastLeft = ""
  let lastTop = ""
  let lastWidth = ""
  let lastHeight = ""

  const invalidate = () => {
    dirty = true
    hasClip = false
    cachedMasks = null
    cachedAdjacent = null
    cachedCaptions = null
  }

  const onEvent = () => invalidate()

  if (typeof window !== "undefined") {
    window.addEventListener("scroll", onEvent, { capture: true, passive: true })
    window.addEventListener("resize", onEvent, { passive: true })
    window.addEventListener("focusin", onEvent, { capture: true, passive: true })
    window.addEventListener("input", onEvent, { capture: true, passive: true })
    const vv = window.visualViewport
    if (vv) {
      vv.addEventListener("resize", onEvent, { passive: true })
      vv.addEventListener("scroll", onEvent, { passive: true })
    }
  }

  let observer: MutationObserver | undefined
  if (typeof MutationObserver === "function" && root) {
    observer = new MutationObserver(records => {
      for (const r of records) {
        if (r.type === "childList") {
          // Ignore pure text-node swaps on percentage counters; only structural Element changes move geometry.
          let structural = false
          for (const n of r.addedNodes) if (n.nodeType === 1) { structural = true; break }
          if (!structural) for (const n of r.removedNodes) if (n.nodeType === 1) { structural = true; break }
          if (structural) {
            invalidate()
            return
          }
        }
      }
    })
    observer.observe(root, { childList: true, subtree: true })
  }

  const dispose = () => {
    observer?.disconnect()
    observer = undefined
    if (typeof window !== "undefined") {
      window.removeEventListener("scroll", onEvent, true)
      window.removeEventListener("resize", onEvent)
      window.removeEventListener("focusin", onEvent, true)
      window.removeEventListener("input", onEvent, true)
      const vv = window.visualViewport
      if (vv) {
        vv.removeEventListener("resize", onEvent)
        vv.removeEventListener("scroll", onEvent)
      }
    }
    cachedMasks = null
    cachedAdjacent = null
    cachedCaptions = null
  }

  return {
    isDirty: () => dirty,
    invalidate,
    commit: () => { dirty = false },
    clip(resolve) {
      if (!dirty && hasClip) return cachedClip
      cachedClip = resolve()
      hasClip = true
      return cachedClip
    },
    masks(clip, boardCard) {
      if (!dirty && cachedMasks && cachedMasksBoardCard === boardCard && sameRect(cachedMasksClip, clip)) return cachedMasks
      cachedMasks = cardMasks(clip, preview, boardCard)
      cachedMasksBoardCard = boardCard
      cachedMasksClip = { left: clip.left, top: clip.top, right: clip.right, bottom: clip.bottom, width: clip.width, height: clip.height }
      return cachedMasks
    },
    adjacent(pane, card, clip) {
      if (
        !dirty
        && cachedAdjacent
        && cachedAdjacentPane === pane
        && cachedAdjacentCard === card
        && sameRect(cachedAdjacentClip, clip)
      ) {
        return cachedAdjacent
      }
      const out: DOMRect[] = []
      for (const other of pane.querySelectorAll(ADJACENT_SELECTOR)) {
        if (other === card || other.contains(card)) continue
        const r = other.getBoundingClientRect()
        if (r.width > 0 && r.height > 0 && r.bottom > clip.top && r.top < clip.bottom) out.push(r)
      }
      cachedAdjacent = out
      cachedAdjacentPane = pane
      cachedAdjacentCard = card
      cachedAdjacentClip = { left: clip.left, top: clip.top, right: clip.right, bottom: clip.bottom, width: clip.width, height: clip.height }
      return out
    },
    captions() {
      if (!dirty && cachedCaptions) return cachedCaptions
      const nodes = document.querySelectorAll("[data-effect-caption]")
      const out: DOMRect[] = []
      for (const el of nodes) {
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) out.push(r)
      }
      cachedCaptions = out
      return out
    },
    syncCanvas(canvas, clip) {
      // Pixel-art effects snap coordinates to integer CSS pixels; 1x backing store
      // keeps crisp pixel edges while cutting clear/raster/composite work by 4x on 2x screens.
      const dpr = 1
      const w = Math.max(1, Math.ceil(clip.width))
      const h = Math.max(1, Math.ceil(clip.height))
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
      const nextLeft = `${clip.left}px`
      const nextTop = `${clip.top}px`
      const nextWidth = `${clip.width}px`
      const nextHeight = `${clip.height}px`
      if (nextLeft !== lastLeft) { canvas.style.left = nextLeft; lastLeft = nextLeft }
      if (nextTop !== lastTop) { canvas.style.top = nextTop; lastTop = nextTop }
      if (nextWidth !== lastWidth) { canvas.style.width = nextWidth; lastWidth = nextWidth }
      if (nextHeight !== lastHeight) { canvas.style.height = nextHeight; lastHeight = nextHeight }
      return dpr
    },
    dispose,
  }
}
