/**
 * Tiny retry-preview interceptor mounted in app.tsx; loads `retry-preview.tsx` and its CSS
 * lazily when someone requests a quest retry (`what: "again"`).
 */
import { useEffect, useState } from "react"
import { onHello, registerRetryPreview, type Answer } from "../live.ts"
import { onWhere } from "../where.ts"
import { later } from "./later.tsx"

const LazyRetryPreviewHost = later(async () => (await import("./retry-preview.tsx")).RetryPreviewHost, "div")

type QueuedCall =
  | { source: "order"; raw: object }
  | { source: "change"; raw: object; ms?: number; resolve: (answer: Answer) => void }

let queue: QueuedCall[] = []
let realHandler: { order: (raw: object) => boolean; change: (raw: object, ms?: number) => Promise<Answer> } | undefined

function clearQueue(answer: Answer) {
  const pending = queue
  queue = []
  for (const call of pending) if (call.source === "change") call.resolve(answer)
}

export function RetryPreviewLazyHost() {
  const [activated, setActivated] = useState(false)

  useEffect(() => {
    // A new connection or page must never inherit actions captured while the chunk was loading.
    const cancel = () => clearQueue({ ok: false, why: "", cancelled: true })
    const offHello = onHello(cancel)
    const offWhere = onWhere(cancel)
    const enqueue = (call: QueuedCall) => {
      queue.push(call)
      setActivated(true)
      void LazyRetryPreviewHost.load().catch(() => {
        clearQueue({ ok: false, why: "Could not load retry preview. Nothing was sent." })
      })
    }
    const stub = {
      order(raw: object): boolean {
        enqueue({ source: "order", raw })
        return false
      },
      change(raw: object, ms?: number): Promise<Answer> {
        return new Promise<Answer>(resolve => enqueue({ source: "change", raw, ms, resolve }))
      },
    }
    registerRetryPreview(stub)
    return () => {
      offHello()
      offWhere()
      cancel()
      if (!realHandler) registerRetryPreview(undefined)
    }
  }, [])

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
