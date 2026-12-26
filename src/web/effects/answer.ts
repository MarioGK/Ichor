/**
 * What the eye sees when a finger taps: each of the eight answers has a movement of its own, on the thing that was tapped.
 * press gives way, send flies off, tick lights up, arm shakes; open widens, close draws together, switch slides through; count jumps.
 * Only transform and opacity, at most 240 ms, and it takes no tap away. It lies above the page, so it is also seen when the page changes.
 */
import { POWER, prefs, reducedMotion } from "./prefs.ts"
import type { MoveFeel } from "./types.ts"

let last: { el: Element; at: number } | undefined
/** What was tapped last, for the many places that only say what kind of move it was. */
export const tapped = (): Element | null => (last && performance.now() - last.at < 700 ? last.el : null)
if (typeof document !== "undefined") {
  const note = (e: Event) => {
    const el = (e.target as Element | null)?.closest?.("button, a, summary, label, [role=button], [role=tab], [role=option], [data-place], [data-quest]")
    last = el ? { el, at: performance.now() } : undefined
  }
  addEventListener("pointerdown", note, { capture: true, passive: true })
  addEventListener("click", note, { capture: true, passive: true })
}

/** The line under a tab goes from the one that was chosen to the one that is tapped. Without an old one it runs through. */
function slide(el: Element, r: DOMRect, duration: number, easing: string, strong: number): boolean {
  const CHOSEN = '[aria-selected="true"], [aria-pressed="true"], [aria-current="page"], [aria-current="true"]'
  const from = [...el.parentElement?.querySelectorAll(CHOSEN) ?? []].find(e => e !== el && !el.contains(e))?.getBoundingClientRect()
  const beside = from && from.width > 0 && Math.abs(from.top - r.top) < 12, below = from && from.width > 0 && !beside && Math.abs(from.left - r.left) < 12
  const node = document.createElement("div"), line = node.appendChild(document.createElement("i"))
  node.className = "tap-answer"
  node.dataset.kind = "switch"
  node.setAttribute("aria-hidden", "true")
  Object.assign(node.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, opacity: String(Math.min(1, .75 * strong)), overflow: beside || below ? "visible" : "hidden" })
  if (below) node.dataset.side = "true"
  document.documentElement.append(node)
  const start = beside ? `translateX(${from.left - r.left}px) scaleX(${from.width / r.width})` : below ? `translateY(${from.top - r.top}px)` : "translateX(-100%)"
  const a = line.animate([{ opacity: 1, transform: start }, { opacity: 1, transform: "none", offset: .75 }, { opacity: 0, transform: "none" }], { duration, easing, fill: "both" })
  a.onfinish = a.oncancel = () => node.remove()
  return true
}

const LONG: Record<MoveFeel, number> = { press: 130, send: 220, tick: 200, arm: 180, open: 220, close: 200, switch: 220, count: 240 }
const SHAPES: Partial<Record<MoveFeel, Keyframe[]>> = {
  open: [{ opacity: .9, transform: "scale(.94, .8)" }, { opacity: 0, transform: "scale(1.03, 1.14)" }],
  close: [{ opacity: .9, transform: "scale(1.03, 1.14)" }, { opacity: 0, transform: "scale(.94, .7)" }],
  tick: [{ opacity: 1, transform: "scale(1)" }, { opacity: 0, transform: "scale(1.02, 1.1)" }],
}

/** Shows the answer. Says whether anything was to be seen. */
export function answer(kind: MoveFeel, el: Element | null | undefined): boolean {
  const { strength } = prefs(), power = POWER[strength]
  if (!el?.isConnected || power === 0 || reducedMotion() || document.hidden || typeof el.animate !== "function") return false
  const strong = strength === "wild" ? 1.5 : strength === "calm" ? .6 : 1, duration = LONG[kind], easing = "cubic-bezier(.2, .8, .2, 1)"
  if (kind === "count") {
    el.animate([{ transform: "scale(1)" }, { transform: `scale(${1 + .28 * strong})`, offset: .3 }, { transform: "scale(1)" }], { duration, easing })
    return true
  }
  if (kind === "arm") {
    const x = 3 * strong
    el.animate([0, -x, x, -x / 2, 0].map(v => ({ translate: `${v}px 0` })), { duration, easing: "ease-out" })
  } else if (kind === "press" || kind === "send" || kind === "tick") {
    el.animate([{ scale: "1" }, { scale: String(1 - .045 * strong), offset: .35 }, { scale: "1" }], { duration, easing })
  }
  if (kind === "press" || kind === "arm") return true

  const r = el.getBoundingClientRect()
  if (r.width < 8 || r.height < 8 || r.width > innerWidth * 1.5 || r.bottom < 0 || r.top > innerHeight) return false
  if (kind === "switch") return slide(el, r, duration, easing, strong)
  // A large thing that is tapped, such as a whole card, answers at its edge only.
  const node = document.createElement("div"), line = node.appendChild(document.createElement("i"))
  node.className = "tap-answer"
  node.dataset.kind = kind
  node.setAttribute("aria-hidden", "true")
  Object.assign(node.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, opacity: String(Math.min(1, .75 * strong)) })
  document.documentElement.append(node)
  const frames = SHAPES[kind] ?? [{ opacity: 1, transform: "translateX(-100%)" }, { opacity: 0, transform: "translateX(100%)" }]
  const a = line.animate(frames, { duration, easing, fill: "both" })
  const gone = () => node.remove()
  a.onfinish = gone
  a.oncancel = gone
  return true
}
