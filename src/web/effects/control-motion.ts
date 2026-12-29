import { POWER, prefs, reducedMotion, subscribePrefs, watchDevice } from "./prefs.ts"
import type { MoveFeel } from "./types.ts"

type Phase = "enter" | "exit" | "expand" | "collapse" | "on" | "off" | "pending" | "success" | "failure" | "neutral"
type Shape = "menu" | "sheet" | "dialog" | "drawer" | "tip" | "disclosure" | "toggle" | "result"
type Stop = () => void
const noop = () => {}
const active = new Map<Element, Stop>()
let preview: Stop | undefined
const departures = new Map<string, Stop>()

export function cancelControlMotion(el: Element | null): void {
  if (el) active.get(el)?.()
}

function stopAll() {
  for (const stop of active.values()) stop()
}

if (typeof window !== "undefined") {
  subscribePrefs(stopAll)
  watchDevice(() => { if (reducedMotion()) stopAll() })
  document.addEventListener("visibilitychange", () => { if (document.hidden) stopAll() })
  window.addEventListener("pagehide", stopAll)
  // Fixed paint must never drift onto another control when its pane scrolls.
  window.addEventListener("resize", stopAll)
  window.addEventListener("scroll", event => {
    for (const [el, stop] of active) {
      if (!el.isConnected || event.target === document || (event.target instanceof Element && event.target.contains(el))) stop()
    }
  }, { capture: true, passive: true })
}

export function motionPower(el: Element | null | undefined) {
  return el?.isConnected && typeof el.animate === "function" && !document.hidden && !reducedMotion() && !el.closest("[inert]")
    ? POWER[prefs().strength] : 0
}

/** The callback owns only this animation, even if a later render reuses the element. */
export function trackMotion(el: Element, animation: Animation, duration: number, node?: HTMLElement, departure?: string): Stop {
  active.get(el)?.()
  let frame = 0
  const stop = () => {
    if (active.get(el) !== stop) return
    active.delete(el)
    if (preview === stop) preview = undefined
    if (departure && departures.get(departure) === stop) departures.delete(departure)
    clearTimeout(timer)
    cancelAnimationFrame(frame)
    animation.onfinish = animation.oncancel = null
    animation.cancel()
    node?.remove()
  }
  const check = () => {
    if (!el.isConnected || el.closest("[inert]") || el.checkVisibility?.({ visibilityProperty: true }) === false) stop()
    else frame = requestAnimationFrame(check)
  }
  if (el.closest(".fx-lists")) {
    preview?.()
    preview = stop
  }
  active.set(el, stop)
  if (departure) departures.set(departure, stop)
  else frame = requestAnimationFrame(check)
  const timer = setTimeout(stop, duration + 80)
  animation.onfinish = animation.oncancel = stop
  return stop
}

// A top-layer element escapes its ancestors' overflow. Clip its children up to that boundary.
function bounds(el: Element) {
  const rect = el.getBoundingClientRect(), view = window.visualViewport
  let x = Math.max(rect.left, view?.offsetLeft ?? 0), y = Math.max(rect.top, view?.offsetTop ?? 0)
  let right = Math.min(rect.right, (view?.offsetLeft ?? 0) + (view?.width ?? innerWidth))
  let bottom = Math.min(rect.bottom, (view?.offsetTop ?? 0) + (view?.height ?? innerHeight))
  const layer = el.closest(CSS.supports("selector(:popover-open)") ? ":modal,:popover-open" : "dialog[open]")
  for (let p = el.parentElement; p && el !== layer; p = p.parentElement) {
    const style = getComputedStyle(p)
    if (style.overflowX !== "visible" || style.overflowY !== "visible") {
      const r = p.getBoundingClientRect()
      if (style.overflowX !== "visible") {
        x = Math.max(x, r.left + p.clientLeft)
        right = Math.min(right, r.left + p.clientLeft + p.clientWidth)
      }
      if (style.overflowY !== "visible") {
        y = Math.max(y, r.top + p.clientTop)
        bottom = Math.min(bottom, r.top + p.clientTop + p.clientHeight)
      }
    }
    if (p === layer) break
  }
  return { x, y, width: right - x, height: bottom - y, layer }
}

// A component transition during dispatch owns the visual instead of the trigger's fallback.
let claim: ((el: Element) => void) | undefined
export function onControlMotion(listener: (el: Element) => void) {
  claim = listener
}

export function controlMotion(el: Element, phase: Phase, shape: Shape): Stop {
  claim?.(el)
  return edge(el, phase, shape)
}

export function tapEdge(el: Element, kind: MoveFeel): boolean {
  return edge(el, "neutral", "result", kind) !== noop
}

/** Capture geometry and paint only. No DOM clone, text, form state or media survives dismissal. */
function edge(el: Element, phase: Phase, shape: Shape, kind?: MoveFeel): Stop {
  active.get(el)?.()
  const power = motionPower(el)
  if (!power || el.checkVisibility?.({ visibilityProperty: true }) === false) return noop
  const { x, y, width, height, layer } = bounds(el)
  if (width < 2 || height < 2) return noop
  const leaving = phase === "exit" || phase === "collapse"
  // A loading sheet can become a full-height panel. Its replacement owns
  // the top layer even when the two edges have different coordinates.
  const slot = shape === "sheet" || shape === "dialog" ? "modal" : [shape, Math.round(x), Math.round(y)].join("/")
  if (!kind) departures.get(slot)?.()

  const calm = power < 1, wild = power > 1
  const distance = calm ? 2 : wild ? 16 : 8
  const stroke = calm ? 1 : wild ? 3 : 2
  const style = getComputedStyle(el)
  // Bundled CSS can express the same duration as 160ms or .16s.
  const time = style.getPropertyValue("--move").trim().split(/\s+/, 1)[0] ?? ""
  const base = parseFloat(time) * (time.endsWith("ms") ? 1 : 1000)
  const duration = Math.max(100, Math.min(240, (base || 160) + (calm ? -60 : wild ? 40 : -20)))
  const color = phase === "success" ? "var(--done)" : phase === "failure" ? "var(--bad)"
    : phase === "pending" || phase === "off" || leaving || kind === "close" ? "var(--silver)" : "var(--bright)"
  const node = document.createElement("div")
  node.inert = true
  node.setAttribute("aria-hidden", "true")
  node.dataset.controlMotion = phase
  node.dataset.shape = shape
  if (kind) {
    node.className = "tap-answer"
    node.dataset.kind = kind
  }
  Object.assign(node.style, {
    position: "fixed", pointerEvents: "none", overflow: "hidden", zIndex: "2147483646",
    inset: "auto", margin: "0", padding: "0", border: "0", background: "transparent",
    left: x + "px", top: y + "px", width: width + "px", height: height + "px",
  })
  const rim = node.appendChild(document.createElement("div"))
  const line = kind === "switch" || phase === "pending"
  Object.assign(rim.style, {
    position: "absolute", inset: line ? "auto 0 0" : "0", height: line ? stroke + "px" : "auto",
    background: line ? color : leaving ? style.backgroundColor : "transparent",
    boxShadow: "inset 0 0 0 " + stroke + "px " + color + (wild ? ", inset 0 0 0 6px var(--seam-2)" : ""),
    clipPath: line || calm ? "none" : "polygon(0 4px,4px 4px,4px 0,calc(100% - 4px) 0,calc(100% - 4px) 4px,100% 4px,100% calc(100% - 4px),calc(100% - 4px) calc(100% - 4px),calc(100% - 4px) 100%,4px 100%,4px calc(100% - 4px),0 calc(100% - 4px))",
  })
  document.documentElement.append(node)
  if (layer && typeof node.showPopover === "function") {
    node.popover = "manual"
    try { node.showPopover() } catch { node.remove(); return noop }
  }
  const horizontal = kind === "tick" || line || shape === "drawer" || shape === "toggle" || phase === "failure" || kind === "send"
  const sign = phase === "on" || kind === "send" || line || shape === "menu" || shape === "disclosure"
    || (shape === "drawer" && x + width / 2 < innerWidth / 2) ? -1 : 1
  const travel = (n: number) => "translate" + (horizontal ? "X" : "Y") + "(" + sign * n + "px)"
  const contact = { transform: travel(0), opacity: calm ? .52 : 1 }
  const away = { transform: travel(line ? Math.min(width, distance * 3) : distance), opacity: leaving || kind === "close" ? 0 : .35 }
  const rebound = { transform: travel(calm ? 0 : wild ? -3 : -1), opacity: .75 }
  const frames = leaving || kind === "close" ? [contact, rebound, away] : [away, contact, rebound, { ...contact, opacity: 0 }]
  const animation = rim.animate(frames, { duration, fill: "both", easing: calm ? "ease-out" : "steps(9, end)" })
  return trackMotion(el, animation, duration, node, leaving ? slot : undefined)
}
