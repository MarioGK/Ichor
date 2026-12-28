/**
 * Measures the complete rendered `.gchat-msg-text` at its actual available width
 * and reports whether it occupies more than two distinct rendered lines.
 * Unmeasured God replies (including SSR) default to ineligible so full text
 * renders without a premature toggle.
 */
import { useLayoutEffect, useRef, useState } from "react"

const MAX_SHORT_LINES = 2
const REPLACED_TAGS = new Set(["IMG", "VIDEO", "CANVAS", "IFRAME", "SVG", "HR"])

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
    let rafId: number | undefined
    let lastWidth = -1

    const measure = () => {
      if (!alive) return
      const width = wrapEl.getBoundingClientRect().width
      if (width <= 0.5) return
      lastWidth = width
      const next = exceedsLineLimit(textEl, MAX_SHORT_LINES)
      setMeasured(prev => (prev.key === key && prev.eligible === next ? prev : { key, eligible: next }))
    }

    const schedule = () => {
      if (!alive || rafId !== undefined) return
      rafId = requestAnimationFrame(() => {
        rafId = undefined
        measure()
      })
    }

    measure()

    let ro: ResizeObserver | undefined
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(entries => {
        const entry = entries[0]
        const width = entry?.contentRect?.width ?? wrapEl.getBoundingClientRect().width
        if (Math.abs(width - lastWidth) > 0.5) schedule()
      })
      ro.observe(wrapEl)
    }

    let mo: MutationObserver | undefined
    if (typeof MutationObserver !== "undefined") {
      mo = new MutationObserver(schedule)
      mo.observe(textEl, { childList: true, subtree: true, characterData: true })
    }

    textEl.addEventListener("load", schedule, true)
    const fonts = textEl.ownerDocument?.fonts
    fonts?.addEventListener?.("loadingdone", schedule)
    void fonts?.ready?.then(() => {
      if (alive) schedule()
    })

    return () => {
      alive = false
      if (rafId !== undefined) cancelAnimationFrame(rafId)
      ro?.disconnect()
      mo?.disconnect()
      textEl.removeEventListener("load", schedule, true)
      fonts?.removeEventListener?.("loadingdone", schedule)
    }
  }, [enabled, key, text])

  const eligible = enabled && measured.key === key ? measured.eligible : false
  return { wrapRef, textRef, eligible }
}
