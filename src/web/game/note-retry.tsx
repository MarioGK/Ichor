/**
 * Accessible Try again action for a failed open owner note.
 * Calls the workspace-scoped `note.retry` order with the exact retry generation,
 * prevents double taps, and shows rejection text inline without losing content.
 */
import { useState } from "react"
import type { Message, Project } from "../../types.ts"
import { change, useLiveSlice, type Answer } from "../live.ts"
import { Button } from "./kit.tsx"

export type RetryEligibilityOptions = {
  projects: readonly Project[]
  guest: boolean
  reading?: boolean
  mine?: boolean
}

/** Browser-side eligibility matching the server's `isOwnerNote` + failed open guard. */
export function canRetryFailedNote(m: Message, opts: RetryEligibilityOptions): boolean {
  if (opts.guest) return false
  if (opts.reading) return false
  if (opts.mine === false) return false
  if (m.from !== "you" || m.note !== "open" || m.state !== "failed") return false
  if (m.wake || m.todo || m.habit || m.back) return false
  if (m.hops !== undefined && m.hops > 0) return false
  if (m.by && opts.projects.some(p => p.id === m.by)) return false
  const p = opts.projects.find(x => x.id === m.project)
  if (!p || p.archived) return false
  if (p.reading?.includes(m.id)) return false
  return true
}

export function FailedNoteRetry({
  m,
  projects,
  guest,
  reading,
  mine,
  onRetry,
}: {
  m: Message
  projects: readonly Project[]
  guest: boolean
  reading?: boolean
  mine?: boolean
  onRetry?: (payload: { project: string; id: string; retrySeq: number }) => Promise<Answer>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const role = useLiveSlice(s => s.me?.role)
  const eligible = canRetryFailedNote(m, { projects, guest, reading, mine })
  if (!eligible || (role === "member" && (!mine || m.retrySeq === undefined ||
      !projects.some(p => p.id === m.project && p.projectOwner)))) return null

  const run = async () => {
    if (busy) return
    setBusy(true)
    setError(undefined)
    const payload = { project: m.project, id: m.id, retrySeq: m.retrySeq ?? 0 }
    try {
      const res = await (onRetry ? onRetry(payload) : change("note.retry", payload))
      if (!res.ok) setError(res.why || "Could not retry this note.")
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not retry this note.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="gchat-retry">
      <Button
        kind="quiet"
        size="sm"
        className="gchat-retry-btn"
        disabled={busy}
        aria-label="Try again to send this message to the God"
        onClick={() => void run()}
      >
        {busy ? "Retrying…" : "Try again"}
      </Button>
      {error && <span className="gchat-retry-err" role="alert">{error}</span>}
    </span>
  )
}
