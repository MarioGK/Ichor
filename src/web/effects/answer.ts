/**
 * What the eye sees when a finger taps: each of the eight answers has a movement of its own, on the thing that was tapped.
 * press gives way, send flies off, tick lights up, arm shakes; open widens, close draws together, switch slides through; count jumps.
 * Only transform and opacity, at most 240 ms, and it takes no tap away. It lies above the page, so it is also seen when the page changes.
 */
import { POWER, prefs, reducedMotion } from "./prefs.ts"
import type { MoveFeel } from "./types.ts"

let last: { el: Element; at: number } | undefined
let switchTarget: Element | undefined
let activeTapNode: HTMLDivElement | undefined
const activeElAnim = new WeakMap<Element, Animation>()

/** A committed selection owns the edge that first answered the tap. */
export function takeSwitchEdge(el: Element) {
  if (switchTarget === el) clearTapAnswers()
}

function clearTapAnswers() {
  switchTarget = undefined
  activeTapNode?.remove()
  activeTapNode = undefined
}

function animateEl(el: Element, frames: Keyframe[], options: KeyframeAnimationOptions) {
  const prev = activeElAnim.get(el)
  if (prev) prev.cancel()
  const anim = el.animate(frames, options)
  activeElAnim.set(el, anim)
  anim.onfinish = anim.oncancel = () => {
    if (activeElAnim.get(el) === anim) activeElAnim.delete(el)
  }
  return anim
}

/** What was tapped last, for the many places that only say what kind of move it was. */
export const tapped = (): Element | null => (last && performance.now() - last.at < 700 ? last.el : null)
if (typeof document !== "undefined") {
  const note = (e: Event) => {
    const el = (e.target as Element | null)?.closest?.("button, a, summary, label, [role=button], [role=tab], [role=option], [data-quest]")
    last = el ? { el, at: performance.now() } : undefined
  }
  addEventListener("pointerdown", note, { capture: true, passive: true })
  addEventListener("click", note, { capture: true, passive: true })
}

/** The line under a tab goes from the one that was chosen to the one that is tapped. Without an old one it runs through. */
function slide(el: Element, r: DOMRect, duration: number, easing: string, strong: number): boolean {
  clearTapAnswers()
  const CHOSEN = '[aria-selected="true"], [aria-pressed="true"], [aria-current="page"], [aria-current="true"]'
  const from = [...el.parentElement?.querySelectorAll(CHOSEN) ?? []].find(e => e !== el && !el.contains(e))?.getBoundingClientRect()
  const beside = from && from.width > 0 && Math.abs(from.top - r.top) < 12, below = from && from.width > 0 && !beside && Math.abs(from.left - r.left) < 12
  const node = document.createElement("div"), line = node.appendChild(document.createElement("i"))
  node.className = "tap-answer"
  node.dataset.kind = "switch"
  node.setAttribute("aria-hidden", "true")
  Object.assign(node.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, opacity: String(Math.min(1, .82 * strong)), overflow: beside || below ? "visible" : "hidden" })
  if (below) node.dataset.side = "true"
  document.documentElement.append(node)
  activeTapNode = node
  switchTarget = el
  const start = beside ? `translateX(${from.left - r.left}px) scaleX(${from.width / r.width})` : below ? `translateY(${from.top - r.top}px)` : "translateX(-100%)"
  const a = line.animate([{ opacity: 1, transform: start }, { opacity: 1, transform: "none", offset: .72 }, { opacity: 0, transform: "none" }], { duration, easing, fill: "both" })
  a.onfinish = a.oncancel = () => {
    node.remove()
    if (activeTapNode === node) clearTapAnswers()
  }
  return true
}

const LONG: Record<MoveFeel, number> = { press: 130, send: 210, tick: 190, arm: 170, open: 210, close: 190, switch: 210, count: 240 }
const SHAPES: Partial<Record<MoveFeel, Keyframe[]>> = {
  open: [{ opacity: .92, transform: "scale(.94, .82)" }, { opacity: .65, transform: "scale(1.01, 1.06)", offset: .5 }, { opacity: 0, transform: "scale(1.03, 1.12)" }],
  close: [{ opacity: .92, transform: "scale(1.03, 1.12)" }, { opacity: .55, transform: "scale(.98, .92)", offset: .5 }, { opacity: 0, transform: "scale(.94, .74)" }],
  tick: [{ opacity: 1, transform: "scale(1)" }, { opacity: .9, transform: "scale(1.02, 1.06)", offset: .45 }, { opacity: 0, transform: "scale(1.03, 1.1)" }],
}

/** Shows the answer. Says whether anything was to be seen. */
export function answer(kind: MoveFeel, el: Element | null | undefined): boolean {
  const { strength } = prefs(), power = POWER[strength]
  if (!el?.isConnected || power === 0 || reducedMotion() || document.hidden || typeof el.animate !== "function") return false
  const strong = strength === "wild" ? 1.45 : strength === "calm" ? .65 : 1, duration = LONG[kind], easing = "cubic-bezier(.2, .8, .2, 1)"
  if (kind === "count") {
    clearTapAnswers()
    animateEl(el, [{ transform: "scale(1)" }, { transform: `scale(${1 + .24 * strong})`, offset: .3 }, { transform: "scale(1)" }], { duration, easing })
    return true
  }
  if (kind === "arm") {
    clearTapAnswers()
    const x = 3 * strong
    animateEl(el, [
      { transform: "translateX(0px)" },
      { transform: `translateX(${-x}px)`, offset: .3 },
      { transform: `translateX(${(x * 0.35).toFixed(2)}px)`, offset: .68 },
      { transform: "translateX(0px)" },
    ], { duration, easing: "ease-out" })
  } else if (kind === "press" || kind === "send" || kind === "tick") {
    animateEl(el, [{ transform: "scale(1)" }, { transform: `scale(${(1 - .045 * strong).toFixed(4)})`, offset: .35 }, { transform: "scale(1)" }], { duration, easing })
  }
  if (kind === "press" || kind === "arm") {
    clearTapAnswers()
    return true
  }

  const r = el.getBoundingClientRect()
  if (r.width < 8 || r.height < 8 || r.width > innerWidth * 1.5 || r.bottom < 0 || r.top > innerHeight) return false
  if (kind === "switch") return slide(el, r, duration, easing, strong)
  clearTapAnswers()
  // A large thing that is tapped, such as a whole card, answers at its edge only.
  const node = document.createElement("div"), line = node.appendChild(document.createElement("i"))
  node.className = "tap-answer"
  node.dataset.kind = kind
  node.setAttribute("aria-hidden", "true")
  Object.assign(node.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, opacity: String(Math.min(1, .82 * strong)) })
  document.documentElement.append(node)
  activeTapNode = node
  const frames = SHAPES[kind] ?? [{ opacity: 1, transform: "translateX(-100%)" }, { opacity: 0, transform: "translateX(100%)" }]
  const a = line.animate(frames, { duration, easing, fill: "both" })
  const gone = () => {
    node.remove()
    if (activeTapNode === node) clearTapAnswers()
  }
  a.onfinish = gone
  a.oncancel = gone
  return true
}
