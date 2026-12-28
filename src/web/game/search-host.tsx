/**
 * Tiny keyboard shortcut listener (Cmd/Ctrl+K, `/`) that lazy-loads `search.tsx` only when opened.
 */
import { useEffect, useState } from "react"
import type { Project } from "../../types.ts"
import { addIsOpen } from "../add-state.ts"
import { later } from "./later.tsx"
import { openSearch, useSearchOpen } from "./search-state.ts"

const LazySearchPanel = later(async () => (await import("./search.tsx")).SearchPanel, "div")

export function SearchHost({ project }: { project?: Project }) {
  const open = useSearchOpen()
  const [everOpened, setEverOpened] = useState(open)

  useEffect(() => {
    if (open) setEverOpened(true)
  }, [open])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        if (addIsOpen()) return
        e.preventDefault()
        if (!open) openSearch()
      } else if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !open) {
        if (addIsOpen()) return
        const el = e.target as Element | null
        if (!el?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
          e.preventDefault()
          openSearch()
        }
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [open])

  return everOpened ? <LazySearchPanel project={project} /> : null
}
