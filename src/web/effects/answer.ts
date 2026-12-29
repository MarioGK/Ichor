import { motionPower, tapEdge, trackMotion } from "./control-motion.ts"
import type { MoveFeel } from "./types.ts"

let last: { el: Element; at: number } | undefined
export const tapped = (): Element | null => (last && performance.now() - last.at < 700 ? last.el : null)

export function controlOf(event: Event) {
  if (!(event.target instanceof Element)) return null
  const el = event.target.closest("button,a[href],summary,select,input:is([type=checkbox],[type=radio],[type=submit],[type=button],[type=file]),[role=button],[role=tab],[role=option],[role=switch],[role=menuitem],[role=link],[role=checkbox],[role=radio],[role=treeitem]")
  if (!el || el.closest(':disabled,[aria-disabled="true"],.fx-lists,.fx-go')) return null
  return el
}

if (typeof window !== "undefined") {
  const note = (event: Event) => {
    const el = controlOf(event)
    last = el ? { el, at: performance.now() } : undefined
  }
  addEventListener("pointerdown", note, true)
  addEventListener("click", note, true)
  addEventListener("pointercancel", () => { last = undefined }, true)
}

/** One local answer. Press and send acknowledge input without promising a result. */
export function answer(kind: MoveFeel, el: Element | null | undefined): boolean {
  const power = motionPower(el)
  if (!el || !power) return false
  if (kind !== "arm" && kind !== "count" && kind !== "press") return tapEdge(el, kind)
  const amount = Math.min(1.5, power)
  const duration = kind === "count" ? 190 : kind === "arm" ? 140 : 110
  const frames = kind === "arm"
    ? [{ translate: "0px" }, { translate: -3 * amount + "px" }, { translate: amount + "px" }, { translate: "0px" }]
    : kind === "count" ? [{ scale: 1 }, { scale: 1 + .13 * amount, offset: .35 }, { scale: 1 }]
    // Keep the whole tap target reachable on every frame, even at the smallest 44px size.
    : [{ opacity: 1 }, { opacity: 1 - .15 * amount, offset: .35 }, { opacity: 1 }]
  trackMotion(el, el.animate(frames, { duration, easing: power < 1 ? "ease-out" : "steps(7, end)" }), duration)
  return true
}
