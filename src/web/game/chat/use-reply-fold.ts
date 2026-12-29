/**
 * Measures the complete rendered `.gchat-msg-text` at its actual available width
 * and reports whether it occupies more than two distinct rendered lines.
 * Unmeasured God replies (including SSR) default to ineligible so full text
 * renders without a premature toggle.
 *
 * Uses a single shared ResizeObserver, a single document.fonts listener, a single
 * shared RAF read-then-write batch, and a safe fast-path height check to keep
 * large conversations fast without changing fold eligibility.
 */
import { useLayoutEffect, useRef, useState } from "react"

const MAX_SHORT_LINES = 2
const REPLACED_TAGS = new Set(["IMG", "VIDEO", "CANVAS", "IFRAME", "SVG", "HR"])
const REPLACED_SELECTOR = "img, video, canvas, iframe, svg, hr"

type LineBand = { top: number; bottom: number }

function addBand(bands: LineBand[], top: number, bottom: number) {
  const height = bottom - top
  for (const band of bands) {
    const overlap = Math.min(bottom, band.bottom) - Math.max(top, band.top)
    const minHeight = Math.min(height, band.bottom - band.top)
    if (minHeight > 0 && overlap > minHeight * 0.4) {
      band.top = Math.min(band.top, top)
      band.bottom = Math.max(band.bottom, bottom)
      return
    }
  }
  bands.push({ top, bottom })
}

function isPlainParagraphStack(root: HTMLElement): boolean {
  const count = root.childElementCount
  if (count === 0) return true
  for (let i = 0; i < count; i++) {
    const child = root.children[i]!
    if (child.tagName !== "P") return false
  }
  return true
}

function exceedsLineLimit(root: HTMLElement, maxLines = MAX_SHORT_LINES): boolean {
  const doc = root.ownerDocument
  if (!doc || typeof doc.createTreeWalker !== "function" || typeof doc.createRange !== "function") {
    return false
  }
  const view = doc.defaultView
  const style = view?.getComputedStyle?.(root)
  const fontSize = style ? parseFloat(style.fontSize) || 14 : 14
  const rawLineHeight = style ? parseFloat(style.lineHeight) : NaN
  const lineHeight = Number.isFinite(rawLineHeight) && rawLineHeight > 0 ? rawLineHeight : fontSize * 1.48

  // Fast path: check overall rendered height only when the full text is visible (not folded/hidden).
  const hasReplaced = typeof root.querySelector === "function" && root.querySelector(REPLACED_SELECTOR) !== null
  if (!hasReplaced && !root.hasAttribute("aria-hidden")) {
    const rootRect = root.getBoundingClientRect()
    if (rootRect.height <= 0.5) return false
    if (rootRect.height <= lineHeight * 1.65) return false
    if (rootRect.height > lineHeight * (maxLines + 0.85) && isPlainParagraphStack(root)) {
      return true
    }
  }

  const rects: LineBand[] = []
  const range = doc.createRange()
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue
      if (!value || !value.trim()) continue
      range.selectNodeContents(node)
      const clientRects = range.getClientRects()
      for (let i = 0; i < clientRects.length; i++) {
        const rect = clientRects[i]!
        if (rect.width <= 0.5 || rect.height <= 0.5) continue
        rects.push({ top: rect.top, bottom: rect.bottom })
      }
      continue
    }
    const el = node as Element
    const tag = el.tagName.toUpperCase()
    if (!REPLACED_TAGS.has(tag)) continue
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0.5 || rect.height <= 0.5) continue
    if (tag !== "HR" && rect.height > lineHeight * (maxLines + 0.15)) {
      return true
    }
    rects.push({ top: rect.top, bottom: rect.bottom })
  }

  if (!rects.length) return false
  rects.sort((a, b) => a.top - b.top || a.bottom - b.bottom)
  const bands: LineBand[] = []
  for (const rect of rects) {
    addBand(bands, rect.top, rect.bottom)
    if (bands.length > maxLines) return true
  }
  return false
}

// --- Shared ResizeObserver, font listener, and single-RAF read-then-write queue ---

type FoldEntry = {
  wrapEl: HTMLDivElement
  textEl: HTMLDivElement
  lastWidth: number
  read: () => boolean | undefined
  apply: (eligible: boolean) => void
}

const byWrap = new Map<Element, FoldEntry>()
const pendingBatch = new Set<FoldEntry>()
let batchRaf: number | undefined
let sharedRo: ResizeObserver | undefined
let fontsListening = false
let fontsReadyFired = false

function flushBatch() {
  batchRaf = undefined
  if (!pendingBatch.size) return
  const entries = [...pendingBatch]
  pendingBatch.clear()
  // Read phase: measure all dirty messages in one layout pass before any React setState.
  const results: Array<{ entry: FoldEntry; eligible: boolean }> = []
  for (const entry of entries) {
    const next = entry.read()
    if (next !== undefined) results.push({ entry, eligible: next })
  }
  // Write phase: apply all state updates together.
  for (const { entry, eligible } of results) entry.apply(eligible)
}

function scheduleEntry(entry: FoldEntry) {
  pendingBatch.add(entry)
  if (batchRaf === undefined && typeof requestAnimationFrame === "function") {
    batchRaf = requestAnimationFrame(flushBatch)
  }
}

function scheduleAll() {
  for (const entry of byWrap.values()) scheduleEntry(entry)
}

function ensureSharedObservers(doc: Document) {
  if (!sharedRo && typeof ResizeObserver !== "undefined") {
    sharedRo = new ResizeObserver(entries => {
      for (const roEntry of entries) {
        const fold = byWrap.get(roEntry.target)
        if (!fold) continue
        const width = roEntry.contentRect?.width ?? fold.wrapEl.getBoundingClientRect().width
        if (Math.abs(width - fold.lastWidth) > 0.5) scheduleEntry(fold)
      }
    })
  }
  if (!fontsListening && doc.fonts) {
    fontsListening = true
    doc.fonts.addEventListener?.("loadingdone", scheduleAll)
    if (!fontsReadyFired) {
      void doc.fonts.ready?.then(() => {
        fontsReadyFired = true
        scheduleAll()
      })
    }
  }
}

export function useReplyFold({
  enabled,
  key,
  text,
}: {
  enabled: boolean
  key: string
  text: string
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLDivElement>(null)
  const [measured, setMeasured] = useState<{ key: string; eligible: boolean }>(() => ({
    key,
    eligible: false,
  }))

  useLayoutEffect(() => {
    if (!enabled) return
    const wrapEl = wrapRef.current
    const textEl = textRef.current
    if (!wrapEl || !textEl) return

    let alive = true

    const entry: FoldEntry = {
      wrapEl,
      textEl,
      lastWidth: -1,
      read() {
        if (!alive) return undefined
        const width = wrapEl.getBoundingClientRect().width
        if (width <= 0.5) return undefined
        entry.lastWidth = width
        return exceedsLineLimit(textEl, MAX_SHORT_LINES)
      },
      apply(next) {
        if (!alive) return
        setMeasured(prev => (prev.key === key && prev.eligible === next ? prev : { key, eligible: next }))
      },
    }

    const initial = entry.read()
    if (initial !== undefined) entry.apply(initial)

    const doc = textEl.ownerDocument
    if (doc) ensureSharedObservers(doc)
    byWrap.set(wrapEl, entry)
    sharedRo?.observe(wrapEl)

    const onSchedule = () => { if (alive) scheduleEntry(entry) }

    let mo: MutationObserver | undefined
    if (typeof MutationObserver !== "undefined") {
      mo = new MutationObserver(onSchedule)
      mo.observe(textEl, { childList: true, subtree: true, characterData: true })
    }

    textEl.addEventListener("load", onSchedule, true)

    return () => {
      alive = false
      pendingBatch.delete(entry)
      byWrap.delete(wrapEl)
      sharedRo?.unobserve(wrapEl)
      mo?.disconnect()
      textEl.removeEventListener("load", onSchedule, true)
    }
  }, [enabled, key, text])

  const eligible = enabled && measured.key === key ? measured.eligible : false
  return { wrapRef, textRef, eligible }
}
