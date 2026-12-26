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
    let frame: number | undefined

    function layout() {
      frame = undefined
      if (!box.current) return
      syncChatViewport(box.current)
      latest.current()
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
    viewport?.addEventListener("resize", schedule)
    viewport?.addEventListener("scroll", schedule)
    layout()

    return () => {
      observer.disconnect()
      window.removeEventListener("resize", schedule)
      viewport?.removeEventListener("resize", schedule)
      viewport?.removeEventListener("scroll", schedule)
      if (frame !== undefined) cancelAnimationFrame(frame)
      clearChatViewport(boxElement)
    }
  }, [box, inner])
}
