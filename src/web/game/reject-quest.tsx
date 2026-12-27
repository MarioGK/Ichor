import { questConfirmation } from "../../quest-confirmation.ts"
/** A rejection uses Stop and keeps History. Every surface confirms the same numbered quest. */
import { useEffect, useState } from "react"
import type { Quest } from "../../types.ts"
import { Icon } from "../icons.tsx"
import { change, liveSnapshot, useConnectionState } from "../live.ts"
import { onWhere } from "../where.ts"
import { Button, Dialog, pushToast } from "./kit.tsx"

type Target = Pick<Quest, "id" | "n" | "title" | "project" | "state">
type Request = { q: Target; workspace: string; confirmation: string; question?: string }
let show: ((request: Request) => void) | undefined

export function requestRejection(q: Target, question?: string) {
  const live = liveSnapshot()
  const project = live.project.find(p => p.id === q.project)
  if (!project || project.archived || live.me?.role !== "owner") return
  const shown = "at" in q && "round" in q ? q as Quest
    : live.quest.find(item => item.id === q.id && item.project === q.project && item.state === q.state)
  if (!shown) return
  show?.({ q, workspace: project.name, question, confirmation: questConfirmation(shown, project) })
}

export function RejectQuest({ q, question, disabled }: { q: Target; question?: string; disabled?: boolean }) {
  return <Button kind="quiet" size="sm" data-reject-quest={q.id} disabled={disabled}
    icon={<Icon name="decline" size={14} />} aria-haspopup="dialog"
    onClick={e => { e.stopPropagation(); requestRejection(q, question) }}>Reject quest</Button>
}

export function RejectQuestHost() {
  const [target, setTarget] = useState<Request>()
  useEffect(() => {
    show = setTarget
    const off = onWhere(() => setTarget(undefined))
    return () => { show = undefined; off() }
  }, [])
  return target && <Confirm key={target.q.id} {...target} dismiss={() => setTarget(undefined)} />
}

function Confirm({ q, workspace, question, confirmation, dismiss }: Request & { dismiss: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const online = useConnectionState() === "open"
  async function reject() {
    if (busy || !online) return
    setBusy(true)
    const result = await change("quest", { id: q.id, what: "stop", rejectState: q.state, rejectQuestion: question, confirmation })
    setBusy(false)
    if (!result.ok) return setError(result.why)
    dismiss()
    pushToast(`Quest #${q.n} rejected. Kept in History.`, { tone: "calm" })
  }
  return <Dialog open title={`Reject quest #${q.n}?`} tone="bad" onClose={() => { if (!busy) dismiss() }}
    footer={<>
      <Button kind="quiet" data-keep-quest disabled={busy} onClick={dismiss}>Cancel</Button>
      <Button kind="danger" asksFirst={false} data-confirm-reject disabled={!online} loading={busy}
        onClick={() => void reject()}>Reject quest</Button>
    </>}>
    <strong style={{ overflowWrap: "anywhere" }}>{workspace} · {q.title}</strong>
    <p>Stop work and close all questions for this quest. You can restart it from History.</p>
    {!online ? <p role="status">Reconnect to reject this quest.</p> : error && <p role="alert">{error}</p>}
  </Dialog>
}
