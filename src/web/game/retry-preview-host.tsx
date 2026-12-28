/**
 * Tiny retry-preview interceptor mounted in app.tsx; loads `retry-preview.tsx` and its CSS
 * lazily only when an owner actually triggers a quest retry (`what: "again"`).
 */
import { useEffect, useState } from "react"
import { registerRetryPreview, type Answer } from "../live.ts"
import { later } from "./later.tsx"

const LazyRetryPreviewHost = later(async () => (await import("./retry-preview.tsx")).RetryPreviewHost, "div")

type QueuedCall =
  | { source: "order"; raw: object }
  | { source: "change"; raw: object; ms?: number; resolve: (answer: Answer) => void }

let queue: QueuedCall[] = []
let realHandler: { order: (raw: object) => boolean; change: (raw: object, ms?: number) => Promise<Answer> } | undefined

export function RetryPreviewLazyHost() {
  const [activated, setActivated] = useState(false)

  useEffect(() => {
    if (activated) return
    const flush = (mod: typeof import("./retry-preview.tsx")) => {
      void mod
    }
    const stub = {
      order(raw: object): boolean {
        queue.push({ source: "order", raw })
        setActivated(true)
        void import("./retry-preview.tsx").then(flush, () => {
          queue = []
        })
        return false
      },
      change(raw: object, ms?: number): Promise<Answer> {
        return new Promise<Answer>(resolve => {
          queue.push({ source: "change", raw, ms, resolve })
          setActivated(true)
          void import("./retry-preview.tsx").then(flush, () => {
            const pending = queue
            queue = []
            for (const c of pending) {
              if (c.source === "change") c.resolve({ ok: false, why: "Could not load retry preview. Nothing was sent." })
            }
          })
        })
      },
    }
    registerRetryPreview(stub)
    return () => {
      if (!realHandler) registerRetryPreview(undefined)
    }
  }, [activated])

  return activated ? <LazyRetryPreviewHost /> : null
}

/** Called by RetryPreviewHost on mount to replay any retry call that triggered lazy loading. */
export function takeQueuedRetryCalls(handler: {
  order: (raw: object) => boolean
  change: (raw: object, ms?: number) => Promise<Answer>
}) {
  realHandler = handler
  const pending = queue
  queue = []
  for (const call of pending) {
    if (call.source === "order") {
      handler.order(call.raw)
    } else {
      void handler.change(call.raw, call.ms).then(call.resolve)
    }
  }
  return () => {
    if (realHandler === handler) realHandler = undefined
  }
}
