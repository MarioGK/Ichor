import { startTransition, useEffect, useState } from "react"
import type { ChatStreamEntry } from "./stream.tsx"

export function useOpeningRows(stream: ChatStreamEntry[], jump: boolean) {
  const [first, setFirst] = useState(() =>
    jump || stream.length <= 48 ? undefined : stream.at(-24)?.key,
  )
  useEffect(() => {
    if (!first) return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => startTransition(() => setFirst(undefined)))
    })
    return () => cancelAnimationFrame(frame)
  }, [first])

  if (!first) return stream
  const index = stream.findIndex(row => row.key === first)
  if (jump || index < 1) {
    setFirst(undefined)
    return stream
  }
  return stream.slice(index)
}
