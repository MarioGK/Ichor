import { useRef, useState } from "react"
import type { Message } from "../../types.ts"
import { change } from "../live.ts"
import { Button } from "./kit.tsx"

export function retryNote({ project, id, retrySeq = 0 }: Message, send = change) {
  return send("note.retry", { project, id, retrySeq })
}

export function RetryNote({ note }: { note: Message }) {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  async function retry() {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError("")
    const answer = await retryNote(note).catch(() => ({ ok: false as const, why: "No connection." }))
    // On success the live message replaces this action, even if the ack arrives first.
    if (answer.ok) return
    pending.current = false
    setBusy(false)
    setError(answer.why)
  }
  return (
    <span className="gchat-signs">
      <span className="gchat-sign" data-tone="bad">Not answered</span>
      <Button kind="you" size="sm" loading={busy} disabled={busy} onClick={retry}>Try again</Button>
      {error && <span role="alert">{error}</span>}
    </span>
  )
}
