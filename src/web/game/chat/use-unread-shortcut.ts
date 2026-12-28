import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import type { NewEntries } from "../../seen.ts"

type Batch = { visit: Set<string> | undefined; keys: string; seq: number }

// The visit's seen set is only an identity here. Dismissing a shortcut must
// never advance the reader's mark or release the jump hold.
export function useUnreadShortcut(
  visit: Set<string> | undefined,
  unread: NewEntries | undefined,
  seq: number | undefined,
  scroll: RefObject<HTMLDivElement | null>,
  items: RefObject<Map<string, HTMLDivElement>>,
) {
  const keys = useMemo(() => JSON.stringify(unread?.entries.map(entry => entry.key) ?? []), [unread])
  const target = unread?.firstKey
  const pending = useRef<Batch | undefined>(undefined)
  const [hidden, setHidden] = useState<Batch>()
  const dismissed = !!hidden && hidden.visit === visit && hidden.keys === keys && hidden.seq === seq

  function exposure(key: string) {
    const box = scroll.current
    const row = items.current.get(key)
    if (!box || !row || !box.contains(row) || document.hidden) return
    const b = box.getBoundingClientRect()
    const r = row.getBoundingClientRect()
    const viewport = window.visualViewport
    const offset = viewport?.offsetTop ?? 0
    const top = Math.max(b.top, offset)
    const bottom = Math.min(b.bottom, offset + (viewport?.height ?? innerHeight))
    if (bottom <= top || !r.height || !r.width) return
    const visible = Math.min(bottom, r.bottom) - Math.max(top, r.top)
    return { visible, required: Math.min(r.height, bottom - top) }
  }

  useLayoutEffect(() => {
    const box = scroll.current
    if (!dismissed || !target || !box) return
    // Ignore temporarily missing rows during history replay.
    const check = () => {
      const current = exposure(target)
      if (current && current.visible <= 0) setHidden(undefined)
    }
    check()
    box.addEventListener("scroll", check)
    const observer = new ResizeObserver(check)
    observer.observe(box)
    return () => {
      box.removeEventListener("scroll", check)
      observer.disconnect()
    }
  }, [dismissed, target, scroll, items])

  return {
    dismissed,
    start(sequence: number) {
      pending.current = { visit, keys, seq: sequence }
    },
    reached(key: string, canPlace: () => boolean) {
      const batch = pending.current
      if (!batch || batch.seq !== seq || batch.visit !== visit || batch.keys !== keys || key !== target) return
      pending.current = undefined
      // Scroll has already centered and anchored the row. This also runs
      // when the browser clamps to the same position and emits no event.
      const current = exposure(key)
      if (canPlace() && current && current.visible > 0 && current.visible >= current.required - 1) setHidden(batch)
    },
  }
}
