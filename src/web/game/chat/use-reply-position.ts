import { useLayoutEffect, useRef, type RefObject } from "react"
import { activeAnswer } from "../../answer-session.ts"
import { useConnectionState, useLiveStore } from "../../live.ts"

// The connection banner and composer can resize in separate layout passes.
// WebKit can clamp the stream in between, before ResizeObserver sees it.
export function useReplyPosition(box: RefObject<HTMLDivElement | null>, chatId: string) {
  const connection = useConnectionState()
  const saved = useRef<{ session: ReturnType<typeof activeAnswer>; top: number } | null>(null)

  useLayoutEffect(() => useLiveStore.subscribe((next, prev) => {
    if (next.state === prev.state) return
    const session = activeAnswer()
    const b = box.current
    saved.current = b && session?.key.startsWith(`reply:${chatId}:`) && b.clientHeight
      ? { session, top: b.scrollTop } : null
  }), [box, chatId])

  useLayoutEffect(() => {
    const before = saved.current
    saved.current = null
    const b = box.current
    if (b && before && before.session === activeAnswer()) b.scrollTop = before.top
  }, [box, chatId, connection])
}
