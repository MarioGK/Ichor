/**
 * Viewport-clamped tooltips with screen-reader announcer, plus Sheet and Dialog overlays.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react"
import { createPortal } from "react-dom"
import { cancelControlMotion, controlMotion } from "../../effects/control-motion.ts"
import { feel } from "../../effects/feel.ts"
import { reducedMotion } from "../../effects/prefs.ts"
import type { Tone } from "../types.ts"
import { Glyph } from "./sigil-frame.tsx"

let tipLiveListener: ((msg: string) => void) | undefined
function announceTip(msg: string) {
  tipLiveListener?.(msg)
}

export type TipProps = {
  text: string
  title?: string
  tone?: Tone
  block?: boolean
  /** What the button of a tip without children is called and shows. */
  label?: string
  mark?: ReactNode
  children?: ReactNode
  className?: string
}

export function TipView({ text, title, tone, block, label, mark, children, className }: TipProps) {
  const tipId = useId()
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const popRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 })
  const tipExitedRef = useRef(false)

  const captureTipExit = useCallback(() => {
    const pop = popRef.current
    if (!pop || !pop.isConnected || tipExitedRef.current) return
    tipExitedRef.current = true
    controlMotion(pop, "exit", "tip")
  }, [])

  const closeTip = useCallback(() => {
    captureTipExit()
    setOpen(false)
    setPinned(false)
  }, [captureTipExit])

  const place = useCallback(() => {
    const anchor = wrapRef.current
    const pop = popRef.current
    if (!anchor || !pop) return
    const ar = anchor.getBoundingClientRect()
    const pr = pop.getBoundingClientRect()
    const pad = 10
    const gap = 8
    const vw = window.innerWidth
    const vh = window.innerHeight
    let left = ar.left + ar.width / 2 - pr.width / 2
    left = Math.max(pad, Math.min(vw - pr.width - pad, left))
    let top = ar.top - pr.height - gap
    if (top < pad) top = ar.bottom + gap
    if (top + pr.height > vh - pad) top = Math.max(pad, vh - pr.height - pad)
    const next = { left: Math.round(left), top: Math.round(top) }
    pop.style.left = `${next.left}px`
    pop.style.top = `${next.top}px`
    setPos(next)
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    place()
  }, [open, text, title, place])

  useLayoutEffect(() => {
    if (!open) return
    const pop = popRef.current
    if (!pop) return
    place()
    tipExitedRef.current = false
    cancelControlMotion(pop)
    const stop = controlMotion(pop, "enter", "tip")
    return () => {
      captureTipExit()
      stop()
    }
  }, [open, place, captureTipExit])

  useEffect(() => {
    if (!open) return
    const onScrollOrResize = () => place()
    // Escape closes only the tip, not the page behind it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        closeTip()
      }
    }
    const onDocPointer = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (wrapRef.current?.contains(target) || popRef.current?.contains(target)) return
      closeTip()
    }
    window.addEventListener("scroll", onScrollOrResize, true)
    window.addEventListener("resize", onScrollOrResize)
    window.addEventListener("keydown", onKey, true)
    document.addEventListener("pointerdown", onDocPointer, true)
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, true)
      window.removeEventListener("resize", onScrollOrResize)
      window.removeEventListener("keydown", onKey, true)
      document.removeEventListener("pointerdown", onDocPointer, true)
    }
  }, [open, place, closeTip])

  const openReadout = () => {
    setOpen(true)
    announceTip(title ? `${title}. ${text}` : text)
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLSpanElement>) => {
    if (e.pointerType !== "touch") return
    const target = e.target as Element | null
    const interactive = target?.closest("button, a, input, select, textarea")
    if (!interactive) {
      e.preventDefault()
      const next = !pinned
      if (!next) captureTipExit()
      setPinned(next)
      setOpen(next)
      if (next) {
        feel("press", { silent: true })
        announceTip(title ? `${title}. ${text}` : text)
      }
    } else {
      openReadout()
    }
  }

  if (!text) return <>{children}</>

  const portal =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={popRef}
            id={tipId}
            role="tooltip"
            className="gk-tip-pop"
            data-tone={tone}
            style={{ left: pos.left, top: pos.top }}
          >
            {title && <span className="gk-tip-title">{title}</span>}
            <span>{text}</span>
          </div>,
          document.body,
        )
      : null

  return (
    <>
      <span
        ref={wrapRef}
        className={`gk-tip-wrap${className ? ` ${className}` : ""}`}
        data-block={block || undefined}
        aria-describedby={open ? tipId : undefined}
        onMouseEnter={() => { if (!pinned) setOpen(true) }}
        onMouseLeave={() => { if (!pinned) { captureTipExit(); setOpen(false) } }}
        onFocusCapture={() => openReadout()}
        onBlurCapture={e => {
          if (!wrapRef.current?.contains(e.relatedTarget as Node | null)) {
            closeTip()
          }
        }}
        onPointerDown={onPointerDown}
      >
        {children ?? (
          <button
            type="button"
            className="gk-tip-btn"
            aria-label={label ?? title ?? "Details"}
            aria-expanded={open}
            onClick={() => {
              const next = !pinned
              if (!next) captureTipExit()
              setPinned(next)
              setOpen(next)
              if (next) openReadout()
            }}
          >
            {mark ?? <Glyph name="info" size={16} />}
          </button>
        )}
      </span>
      {portal}
    </>
  )
}

export function TipAnnouncer() {
  const [msg, setMsg] = useState("")
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined
    tipLiveListener = text => {
      setMsg("")
      requestAnimationFrame(() => setMsg(text))
      if (t !== undefined) clearTimeout(t)
      t = setTimeout(() => setMsg(""), 4000)
    }
    return () => {
      tipLiveListener = undefined
      if (t !== undefined) clearTimeout(t)
    }
  }, [])
  return <div className="gk-sr" role="status" aria-live="polite" aria-atomic="true">{msg}</div>
}

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

// Sheets are portals. aria-modal describes the dialog but does not stop
// focus from reaching chat, or an older sheet underneath a confirmation.
const sheets: HTMLElement[] = []
const blocked = new Set<HTMLElement>()
let savedOverflow = ""

function updateSheets() {
  const top = sheets.at(-1)
  const background = new Set<HTMLElement>()
  const app = document.getElementById("app")
  if (top) {
    if (app && !app.contains(top)) background.add(app)
    for (const sheet of sheets) if (!sheet.contains(top)) background.add(sheet)
    // A sheet can also open inside a native dialog, which already locks
    // the rest of the page. Leave the dialog itself available to the sheet.
    const host = top.parentElement
    if (host && host !== document.body) {
      for (const el of host.children) if (el instanceof HTMLElement && el !== top) background.add(el)
    }
  }
  for (const el of blocked) if (!background.has(el)) {
    el.inert = false
    blocked.delete(el)
  }
  for (const el of background) if (!el.inert) {
    el.inert = true
    blocked.add(el)
  }
}

export type SheetProps = {
  open: boolean
  onClose: () => void
  title: string
  subtitle?: string
  tone?: Tone
  headerExtra?: ReactNode
  footer?: ReactNode
  children: ReactNode
  /** A native modal makes portals outside its subtree inert. */
  portalTarget?: HTMLElement | null
}

export type DialogProps = Pick<SheetProps, "open" | "onClose" | "title" | "children" | "footer" | "tone" | "portalTarget">

export function DialogView(props: DialogProps) {
  return <OverlayFrame {...props} centered />
}

export function SheetView(props: SheetProps) {
  return <OverlayFrame {...props} />
}

function OverlayFrame({ open, onClose, title, subtitle, tone = "calm", headerExtra, footer, children, centered, portalTarget }: SheetProps & { centered?: boolean }) {
  const titleId = useId()
  const sheetRef = useRef<HTMLDivElement | null>(null)
  const closeRef = useRef(onClose)
  useLayoutEffect(() => { closeRef.current = onClose }, [onClose])
  const motionKind = centered ? "dialog" : "sheet"
  const exitedRef = useRef(false)
  const captureExit = useCallback(() => {
    const el = sheetRef.current
    if (!el || !el.isConnected || exitedRef.current) return
    exitedRef.current = true
    controlMotion(el, "exit", motionKind)
  }, [motionKind])
  const closeNow = useCallback(() => {
    captureExit()
    feel("close")
    closeRef.current()
  }, [captureExit])
  const [dragY, setDragY] = useState(0)
  const dragStart = useRef<{ y: number; at: number } | null>(null)

  useLayoutEffect(() => {
    if (!open) return
    const el = sheetRef.current
    if (!el) return
    exitedRef.current = false
    cancelControlMotion(el)
    const stop = controlMotion(el, "enter", motionKind)
    return () => {
      captureExit()
      stop()
    }
  }, [open, motionKind, captureExit])

  useLayoutEffect(() => {
    const backdrop = sheetRef.current?.parentElement
    if (!open || !backdrop) return
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    feel("open")
    if (!sheets.length) savedOverflow = document.body.style.overflow
    sheets.push(backdrop)
    updateSheets()
    document.body.style.overflow = "hidden"

    const focusInside = () => {
      const box = sheetRef.current
      if (sheets.at(-1) !== backdrop || !box || box.contains(document.activeElement)) return
      const first = box.querySelector<HTMLElement>(FOCUSABLE)
      ;(first ?? box).focus({ preventScroll: true })
    }
    focusInside()
    const raf = requestAnimationFrame(focusInside)

    const onKey = (e: KeyboardEvent) => {
      if (sheets.at(-1) !== backdrop) return
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        closeNow()
        return
      }
      if (e.key !== "Tab") return
      const box = sheetRef.current
      if (!box) return
      const nodes = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(n => n.offsetParent !== null)
      if (!nodes.length) {
        e.preventDefault()
        box.focus()
        return
      }
      const first = nodes[0]!
      const last = nodes[nodes.length - 1]!
      if (e.shiftKey && (document.activeElement === first || document.activeElement === box)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }

    const updateViewport = () => {
      const vp = window.visualViewport
      if (!vp) return
      const h = Math.round(vp.height)
      const kb = Math.max(0, Math.round(window.innerHeight - vp.height - vp.offsetTop))
      if (kb === 0 && h === window.innerHeight && Math.round(vp.offsetTop) === 0) {
        backdrop.style.removeProperty("--gk-vv-h")
      } else {
        backdrop.style.setProperty("--gk-vv-h", `${h}px`)
      }
      backdrop.style.setProperty("--gk-kb", `${kb}px`)
    }
    updateViewport()
    window.addEventListener("resize", updateViewport)
    window.visualViewport?.addEventListener("resize", updateViewport)
    window.visualViewport?.addEventListener("scroll", updateViewport)
    window.addEventListener("keydown", onKey, true)

    return () => {
      cancelAnimationFrame(raf)
      const wasTop = sheets.at(-1) === backdrop
      sheets.splice(sheets.indexOf(backdrop), 1)
      updateSheets()
      if (!sheets.length) document.body.style.overflow = savedOverflow
      window.removeEventListener("resize", updateViewport)
      window.visualViewport?.removeEventListener("resize", updateViewport)
      window.visualViewport?.removeEventListener("scroll", updateViewport)
      window.removeEventListener("keydown", onKey, true)
      setDragY(0)
      if (wasTop && trigger?.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [open, portalTarget, closeNow])

  if (!open || (!centered && typeof document === "undefined")) return null

  const onDragStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (centered || window.innerWidth > 760 || (e.target as Element).closest("button, a, input, select, textarea")) return
    cancelControlMotion(sheetRef.current)
    dragStart.current = { y: e.clientY, at: performance.now() }
    e.currentTarget.setPointerCapture?.(e.pointerId)
  }

  const onDragMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragStart.current) return
    const dy = Math.max(0, e.clientY - dragStart.current.y)
    setDragY(dy)
  }

  const onDragCancel = () => {
    if (!dragStart.current) return
    dragStart.current = null
    setDragY(0)
  }

  const onDragEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragStart.current) return
    const dy = Math.max(0, e.clientY - dragStart.current.y)
    const dt = Math.max(1, performance.now() - dragStart.current.at)
    dragStart.current = null
    if (dy > 90 || (dy > 35 && dy / dt > 0.45)) {
      closeNow()
    } else {
      setDragY(0)
    }
  }

  const content = (
    <div
      className="gk-sheet-backdrop"
      data-centered={centered}
      onMouseDown={e => {
        if (e.target === e.currentTarget) closeNow()
      }}
    >
      <div
        ref={sheetRef}
        className="gk-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-tone={tone}
        style={{ transform: dragY > 0 && !reducedMotion() ? `translateY(${dragY}px)` : undefined }}
      >
        <div
          className="gk-sheet-grab-bar"
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onPointerCancel={onDragCancel}
        >
          <span className="gk-sheet-grab" aria-hidden="true" />
        </div>
        <header
          className="gk-sheet-head"
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onPointerCancel={onDragCancel}
        >
          <div className="gk-sheet-titles">
            <h2 id={titleId} className="gk-sheet-title">{title}</h2>
            {subtitle && <p className="gk-sheet-sub">{subtitle}</p>}
          </div>
          {headerExtra}
          <button
            type="button"
            className="gk-sheet-close"
            aria-label="Close"
            onClick={closeNow}
          >
            <Glyph name="close" size={18} />
          </button>
        </header>
        <div className="gk-sheet-body">{children}</div>
        {footer && <footer className="gk-sheet-foot">{footer}</footer>}
      </div>
    </div>
  )
  return typeof document === "undefined" ? content : createPortal(content, portalTarget ?? document.body)
}
