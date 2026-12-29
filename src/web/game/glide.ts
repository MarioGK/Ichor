/**
 * Quest board glide & departure capture.
 * Preserves smooth row transitions for unrelated moves, and captures previous
 * visible Running row, real sigil, and sibling geometry keyed by pane and quest
 * (with bounded expiry) so Scene 2 can fly the real sigil without competing transforms.
 */
import { useLayoutEffect, useRef, type RefObject } from "react"
import { POWER, prefs, reducedMotion } from "../effects/prefs.ts"

export type RectBox = {
  x: number
  y: number
  w: number
  h: number
  r: number
  b: number
  cx: number
  cy: number
}

export type GlideSibling = {
  questId: string
  from: RectBox
}

export type GlideSnapshot = {
  questId: string
  paneKey: string
  fromGroup: string
  toGroup: string
  row: RectBox
  sigil: RectBox | null
  /** Real image/SVG data URL captured from the departing Running row, or null. */
  sigilSrc: string | null
  siblings: GlideSibling[]
  capturedAt: number
  expiresAt: number
}

/** Bounded lifetime for captured departure geometry (ms). */
export const GLIDE_EXPIRY_MS = 3200
const MAX_CAPTURES = 24
const MAX_SVG_CHARS = 64_000

const paneIds = new WeakMap<HTMLElement, string>()
let nextPaneId = 1

const captures = new Map<string, GlideSnapshot>()

function escapeAttr(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&")
}

function toBox(rect: { left: number; top: number; width: number; height: number; right?: number; bottom?: number }): RectBox | null {
  if (!(rect.width > 0 && rect.height > 0)) return null
  const r = rect.right ?? rect.left + rect.width
  const b = rect.bottom ?? rect.top + rect.height
  return {
    x: rect.left,
    y: rect.top,
    w: rect.width,
    h: rect.height,
    r,
    b,
    cx: rect.left + rect.width / 2,
    cy: rect.top + rect.height / 2,
  }
}

export function paneKeyFor(root: HTMLElement | null | undefined): string {
  if (!root) return ""
  const explicit = root.getAttribute?.("data-pane") || root.id
  if (explicit) return explicit
  let id = paneIds.get(root)
  if (!id) {
    id = `pane-${nextPaneId++}`
    paneIds.set(root, id)
  }
  return id
}

function captureKey(paneKey: string, questId: string): string {
  return `${paneKey}::${questId}`
}

function pruneCaptures(now: number): void {
  for (const [k, snap] of captures) {
    if (now >= snap.expiresAt) captures.delete(k)
  }
  while (captures.size > MAX_CAPTURES) {
    const oldest = captures.keys().next().value
    if (oldest === undefined) break
    captures.delete(oldest)
  }
}

function readRealSigilSource(el: Element | null): string | null {
  if (!el) return null
  const img = el.tagName?.toLowerCase() === "img" ? (el as HTMLImageElement) : el.querySelector?.("img")
  if (img) {
    const src = (img as HTMLImageElement).currentSrc || img.getAttribute?.("src") || ""
    return src ? src : null
  }
  const svg = el.tagName?.toLowerCase() === "svg" ? el : el.querySelector?.("svg")
  if (svg && typeof svg.outerHTML === "string") {
    let markup = svg.outerHTML
    if (!markup || markup.length > MAX_SVG_CHARS) return null
    if (!/\bxmlns=/.test(markup)) {
      markup = markup.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"')
    }
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`
  }
  return null
}

/** Read the departure without registering a pane or changing the live capture store. */
export function measureDeparture(rowEl: HTMLElement) {
  const rowBox = toBox(rowEl.getBoundingClientRect())
  if (!rowBox) return null

  const sigilEl = rowEl.querySelector<Element>(".gb-art-svg") ?? rowEl.querySelector<Element>(".face, svg, img")
  const sigilBox = sigilEl ? toBox(sigilEl.getBoundingClientRect()) : null
  const sigilSrc = readRealSigilSource(sigilEl)

  return { row: rowBox, sigil: sigilBox, sigilSrc }
}

function queryQuestRows(root: HTMLElement): HTMLElement[] {
  const nodes = root.querySelectorAll<HTMLElement>("[data-quest]:not([data-motion-caption])")
  return Array.from(nodes)
}

/**
 * Synchronously captures a departing Running row, its real sigil, and visible
 * sibling positions inside `root` before React commits the move.
 */
export function captureGlide(
  root: HTMLElement | null,
  questId: string,
  fromGroup: string,
  toGroup: string,
  now = Date.now(),
): GlideSnapshot | null {
  pruneCaptures(now)
  if (!root || !questId) return null
  const paneKey = paneKeyFor(root)
  if (!paneKey) return null

  const rowEl = root.querySelector<HTMLElement>(`[data-quest="${escapeAttr(questId)}"]:not([data-motion-caption])`)
  if (!rowEl) return null
  const source = measureDeparture(rowEl)
  if (!source) return null

  const siblings: GlideSibling[] = []
  for (const el of queryQuestRows(root)) {
    const id = el.dataset.quest
    if (!id || id === questId) continue
    const b = toBox(el.getBoundingClientRect())
    if (b) siblings.push({ questId: id, from: b })
  }

  const snap: GlideSnapshot = {
    questId,
    paneKey,
    fromGroup,
    toGroup,
    ...source,
    siblings,
    capturedAt: now,
    expiresAt: now + GLIDE_EXPIRY_MS,
  }
  captures.set(captureKey(paneKey, questId), snap)
  return snap
}

/** Reads an unexpired departure capture scoped strictly to `root`'s pane and `questId`. */
export function readGlide(root: HTMLElement | null, questId: string, now = Date.now()): GlideSnapshot | null {
  pruneCaptures(now)
  if (!root || !questId) return null
  const paneKey = paneKeyFor(root)
  if (!paneKey) return null
  const snap = captures.get(captureKey(paneKey, questId))
  if (!snap || snap.questId !== questId || snap.paneKey !== paneKey || now >= snap.expiresAt) return null
  return snap
}

/** Reads and removes a departure capture scoped strictly to `root`'s pane and `questId`. */
export function consumeGlide(root: HTMLElement | null, questId: string, now = Date.now()): GlideSnapshot | null {
  const snap = readGlide(root, questId, now)
  if (!snap || !root) return null
  captures.delete(captureKey(paneKeyFor(root), questId))
  return snap
}

/** Clears departure captures for a pane (or one quest inside that pane). */
export function clearGlide(root: HTMLElement | null, questId?: string): void {
  if (!root) return
  const paneKey = paneKeyFor(root)
  if (!paneKey) return
  if (questId) {
    captures.delete(captureKey(paneKey, questId))
    return
  }
  const prefix = `${paneKey}::`
  for (const k of captures.keys()) {
    if (k.startsWith(prefix)) captures.delete(k)
  }
}

type Spot = { x: number; y: number }
const spots = (root: HTMLElement | null) => {
  const all = new Map<string, Spot>()
  for (const e of root?.querySelectorAll<HTMLElement>("[data-quest]:not([data-motion-caption])") ?? []) {
    const r = e.getBoundingClientRect()
    if (r.height) all.set(e.dataset.quest!, { x: r.left, y: r.top })
  }
  return all
}

/** `groups`: which quest stands in which group now. */
export function useGlide(root: RefObject<HTMLElement | null>, groups: ReadonlyMap<string, string>) {
  const kept = useRef(groups)
  const from = useRef<Map<string, Spot> | undefined>(undefined)
  const deliveries = useRef<Set<string>>(new Set())

  const movedEntries: { id: string; fromGroup: string; toGroup: string }[] = []
  if (kept.current !== groups) {
    for (const [id, toGroup] of groups) {
      const fromGroup = kept.current.get(id)
      if (fromGroup !== undefined && fromGroup !== toGroup) {
        movedEntries.push({ id, fromGroup, toGroup })
      }
    }
  }
  const moved = movedEntries.map(x => x.id)

  const canAnimate =
    movedEntries.length > 0 &&
    movedEntries.length <= 4 &&
    !from.current &&
    typeof document !== "undefined" &&
    !document.hidden &&
    !reducedMotion() &&
    POWER[prefs().strength] > 0

  // While it draws, the page still shows the old places.
  if (canAnimate) {
    const el = root.current
    from.current = spots(el)
    const nextDeliveries = new Set<string>()
    for (const entry of movedEntries) {
      if (entry.fromGroup === "run" && entry.toGroup === "done") {
        nextDeliveries.add(entry.id)
        captureGlide(el, entry.id, entry.fromGroup, entry.toGroup)
      }
    }
    deliveries.current = nextDeliveries
  }

  useLayoutEffect(() => {
    const old = from.current
    const delivered = deliveries.current
    from.current = undefined
    deliveries.current = new Set()
    kept.current = groups
    if (!old) return
    const now = spots(root.current)
    for (const id of moved) {
      // Avoid competing transforms on Running -> Live today deliveries owned by Scene 2.
      if (delivered.has(id)) continue
      const a = old.get(id)
      const b = now.get(id)
      const el = root.current?.querySelector<HTMLElement>(`[data-quest="${escapeAttr(id)}"]`)
      if (!a || !b || !el) continue
      const most = innerHeight * 0.7
      const y = Math.max(-most, Math.min(most, a.y - b.y))
      const x = Math.max(-300, Math.min(300, a.x - b.x))
      if (Math.abs(x) + Math.abs(y) < 4) continue
      el.animate(
        [
          { translate: `${x}px ${y}px`, zIndex: 3, opacity: 0.75 },
          { translate: "0 0", zIndex: 3, opacity: 1 },
        ],
        { duration: 320, easing: "cubic-bezier(.2, .8, .2, 1)" },
      )
    }
  })
}
