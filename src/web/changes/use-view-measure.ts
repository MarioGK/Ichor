/**
 * Layout measurement (container width, scroll container) and persisted display preferences
 * for ChangesView.
 */
import { useCallback, useEffect, useState, type MutableRefObject } from "react"
import { findScrollContainer } from "./helpers.ts"
import { loadPrefs, savePrefs, SPLIT_MIN_WIDTH, WIDE_TREE_WIDTH } from "./loader.ts"
import type { ChangesPrefs } from "./types.ts"

export function useViewMeasure(rootRef: MutableRefObject<HTMLDivElement | null>) {
  const [scrollContainer, setScrollContainer] = useState<HTMLElement | null>(null)
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 0,
  )

  const [prefs, setPrefs] = useState<ChangesPrefs>(() => loadPrefs())
  const updatePrefs = useCallback((patch: Partial<ChangesPrefs>) => {
    setPrefs(prev => {
      const next = { ...prev, ...patch }
      savePrefs(next)
      return next
    })
  }, [])

  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    setScrollContainer(findScrollContainer(el))
    setContainerWidth(el.getBoundingClientRect().width || window.innerWidth)
    if (typeof ResizeObserver === "undefined") {
      const onResize = () => setContainerWidth(el.getBoundingClientRect().width || window.innerWidth)
      window.addEventListener("resize", onResize)
      return () => window.removeEventListener("resize", onResize)
    }
    const ro = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width
      if (w && w > 0) setContainerWidth(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [rootRef])

  const canSplit = containerWidth >= SPLIT_MIN_WIDTH
  const isWideTree = containerWidth >= WIDE_TREE_WIDTH
  const effectiveStyle: "unified" | "split" =
    !canSplit ? "unified" : prefs.layout === "auto" ? "split" : prefs.layout

  return {
    scrollContainer,
    canSplit,
    isWideTree,
    effectiveStyle,
    prefs,
    updatePrefs,
  }
}
