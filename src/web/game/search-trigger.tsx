/**
 * Lightweight search trigger button for the side menu so search.tsx stays out of first load.
 */
import { Icon } from "../icons.tsx"
import { openSearch } from "./search-state.ts"
import "./search-trigger.css"

const isApple = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)

export function SearchTrigger({ label = "Search or move…" }: { label?: string }) {
  return (
    <div className="sr-trigger-wrap">
      <button type="button" className="sr-trigger" onClick={openSearch} aria-label="Search">
        <Icon name="search" size={15} />
        <span className="sr-trigger-text">{label}</span>
        <kbd className="sr-trigger-kbd">{isApple ? "⌘K" : "Ctrl K"}</kbd>
      </button>
    </div>
  )
}
