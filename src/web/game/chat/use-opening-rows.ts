import { startTransition, useEffect, useState } from "react"
import type { ChatStreamEntry } from "./stream.tsx"

/** A normal visit opens at the end. Give those rows a frame before building the older history.
 * Keep the entire stream for unread calculations and mount jump targets immediately. */
export function useOpeningRows(stream: ChatStreamEntry[], jump: boolean) {
  const [first, setFirst] = useState(() =>
    jump || stream.length <= 48 || typeof matchMedia !== "function" || !matchMedia("(max-width: 759px)").matches
      ? undefined : stream.at(-24)?.key,
  )
  useEffect(() => {
    if (!first) return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => startTransition(() => setFirst(undefined)))
    })
    return () => cancelAnimationFrame(frame)
  }, [first])

  if (!first) return stream
  // Keep the boundary fixed if another message arrives before the second frame.
  const index = stream.findIndex(row => row.key === first)
  if (jump || index < 1) {
    setFirst(undefined)
    return stream
  }
  return stream.slice(index)
}
