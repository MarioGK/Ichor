import { useLayoutEffect, useRef, type RefObject } from "react"
import { revealChatAnswer } from "./chat-answer-visibility.ts"
import { clearChatViewport, syncChatViewport } from "./chat-viewport-layout.ts"

export function useChatViewport(
  box: RefObject<HTMLDivElement | null>,
  inner: RefObject<HTMLDivElement | null>,
  onLayout: () => void,
): void {
  const latest = useRef(onLayout)
  useLayoutEffect(() => { latest.current = onLayout }, [onLayout])

  useLayoutEffect(() => {
    const boxElement = box.current
    if (!boxElement) return
    const viewport = window.visualViewport
    const pane = boxElement.closest<HTMLElement>(".chatpane.gchat")
    const app = pane?.closest<HTMLElement>(".app")
    let live = true
    let frame: number | undefined

    function syncFocus() {
      if (!live || !app || !pane) return
      const active = document.activeElement
      const writing = !!active && pane.contains(active) &&
        (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement ||
          (active instanceof HTMLElement && !!active.closest(".say, .write")))
      if (writing) app.setAttribute("data-chat-focus", "")
      else app.removeAttribute("data-chat-focus")
    }
    function afterBlur() { queueMicrotask(syncFocus) }

    function layout() {
      frame = undefined
      if (!box.current) return
      syncChatViewport(box.current)
      latest.current()
      syncFocus()
      if (box.current) revealChatAnswer(box.current)
    }

    function schedule() {
      if (frame === undefined) frame = requestAnimationFrame(layout)
    }

    // Keep writes out of ResizeObserver delivery, including keyboard reflows.
    const observer = new ResizeObserver(schedule)
    observer.observe(boxElement)
    if (inner.current) observer.observe(inner.current)
    window.addEventListener("resize", schedule)
    document.addEventListener("focusin", syncFocus)
    document.addEventListener("focusout", afterBlur)
    viewport?.addEventListener("resize", schedule)
    viewport?.addEventListener("scroll", schedule)
    syncFocus()
    layout()

    return () => {
      live = false
      observer.disconnect()
      window.removeEventListener("resize", schedule)
      document.removeEventListener("focusin", syncFocus)
      document.removeEventListener("focusout", afterBlur)
      viewport?.removeEventListener("resize", schedule)
      viewport?.removeEventListener("scroll", schedule)
      if (frame !== undefined) cancelAnimationFrame(frame)
      app?.removeAttribute("data-chat-focus")
      clearChatViewport(boxElement)
    }
  }, [box, inner])
}
