import { revealEditor } from "../answer-visibility.ts"

/** A keyboard or an incoming notice can shrink the whole quest pane.
 * Only adjust on focus and layout changes. The reader can still scroll away. */
export function keepQuestEditorVisible(pane: HTMLDivElement | null) {
  if (!pane) return
  const viewport = window.visualViewport
  let frame: number | undefined
  const schedule = () => {
    if (frame !== undefined) return
    frame = requestAnimationFrame(() => {
      frame = undefined
      const field = document.activeElement
      if (field instanceof HTMLElement && pane.contains(field) &&
          field.matches("textarea,input:not([type=checkbox],[type=radio],[type=range]),[contenteditable=true]")) {
        revealEditor(pane, field)
      }
    })
  }
  const size = new ResizeObserver(schedule)
  size.observe(pane)
  pane.addEventListener("focusin", schedule)
  viewport?.addEventListener("resize", schedule)
  viewport?.addEventListener("scroll", schedule)
  return () => {
    size.disconnect()
    pane.removeEventListener("focusin", schedule)
    viewport?.removeEventListener("resize", schedule)
    viewport?.removeEventListener("scroll", schedule)
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}
