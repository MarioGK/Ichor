/** A quest that goes to another group of the board is seen going there, instead of being gone here and there at once. */
import { useLayoutEffect, useRef, type RefObject } from "react"
import { POWER, prefs, reducedMotion } from "../effects/prefs.ts"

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
  const kept = useRef(groups), from = useRef<Map<string, Spot> | undefined>(undefined)
  const moved = [...groups].filter(([id, g]) => kept.current.has(id) && kept.current.get(id) !== g).map(x => x[0])
  // While it draws, the page still shows the old places.
  if (moved.length && moved.length <= 4 && !from.current && typeof document !== "undefined" && !document.hidden && !reducedMotion() && POWER[prefs().strength] > 0) from.current = spots(root.current)
  useLayoutEffect(() => {
    const old = from.current
    from.current = undefined
    kept.current = groups
    if (!old) return
    const now = spots(root.current)
    for (const id of moved) {
      const a = old.get(id), b = now.get(id), el = root.current?.querySelector<HTMLElement>(`[data-quest="${CSS.escape(id)}"]`)
      if (!a || !b || !el) continue
      const most = innerHeight * .7, y = Math.max(-most, Math.min(most, a.y - b.y)), x = Math.max(-300, Math.min(300, a.x - b.x))
      if (Math.abs(x) + Math.abs(y) < 4) continue
      el.animate([{ translate: `${x}px ${y}px`, zIndex: 3, opacity: .75 }, { translate: "0 0", zIndex: 3, opacity: 1 }], { duration: 320, easing: "cubic-bezier(.2, .8, .2, 1)" })
    }
  })
}
