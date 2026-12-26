/**
 * One page follows the other as in one place, not as a jump: what lies deeper comes from the right, the way back from the left,
 * pages beside each other from their side of the bar. The new page is there and can be used at once; it only settles, in 170 ms.
 */
import { useLayoutEffect, useRef } from "react"
import { POWER, prefs, reducedMotion } from "../effects/prefs.ts"

export type Where = { page: string; view: string; id?: string; tab?: string; quest?: string }
/** How deep a page lies, and its place from left to right among those beside it (the bar of the phone). */
const PLACES: Record<string, [number, number]> = { menu: [0, 0], world: [0, 0], atlas: [1, 1], chat: [1, 2], board: [1, 3], page: [2, 0], quest: [3, 0] }
const placeOf = (w: Where) => PLACES[w.page === "world" ? "world" : w.view] ?? [2, 0]

/** Which way the new page comes: 1 from the right, -1 from the left, 0 when it is the same page. */
export function wayTo(from: Where | undefined, to: Where): -1 | 0 | 1 {
  if (!from?.page || (from.page === to.page && from.view === to.view && from.id === to.id && from.tab === to.tab && from.quest === to.quest)) return 0
  const [a, x] = placeOf(from), [b, y] = placeOf(to)
  if (a !== b) return b > a ? 1 : -1
  return y < x ? -1 : 1
}

export function usePageGlide(to: Where) {
  const last = useRef<Where | undefined>(undefined)
  useLayoutEffect(() => {
    const from = last.current, way = wayTo(from, to)
    last.current = to
    if (!way || document.hidden || reducedMotion() || POWER[prefs().strength] === 0) return
    // Where chat and board stand side by side only the one that changed moves.
    const side = document.querySelector<HTMLElement>(".app > aside"), main = document.querySelector<HTMLElement>(".app > main")
    const onlyBoard = side && getComputedStyle(side).display !== "none" && (to.view === "board" || (from?.view === "board" && to.view === "chat"))
    const el = onlyBoard ? side : main
    if (!el || typeof el.animate !== "function") return
    el.animate([{ opacity: .35, translate: `${way * 22}px 0` }, { opacity: 1, translate: "0 0" }], { duration: 170, easing: "cubic-bezier(.2, .8, .2, 1)" })
  }, [to.page, to.view, to.id, to.tab, to.quest])
}
