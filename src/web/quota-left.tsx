/** The quota as a member of a God sees it: how much of each kind of model is left, and when there is more. */
import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { formatCountdown } from "../quota-math.ts"
import type { LeftOf, MemberQuota } from "../quota-member.ts"
import { onQuota } from "./live.ts"
import { Button, Meter } from "./game/kit.tsx"
import type { QuotaDialogProps } from "./quota-entry.tsx"
import { clock, useNow } from "./ui.tsx"
import "./quota-left.css"

const Row = ({ name, x, now }: { name: string; x?: LeftOf; now: number }) => x ? <div className="ql-row">
  <Meter label={`${name} · ${x.left} % left`} value={x.left / 100} tone={x.left < 15 ? "bad" : "calm"} size="sm" />
  {x.more !== undefined && x.more > now && <small>More {formatCountdown(x.more, now)}</small>}
</div> : null

export function QuotaLeft({ quota, now }: { quota: MemberQuota; now: number }) {
  if (!quota.models.length) return <p className="ql-dim">Ichor has no numbers yet.</p>
  return <>
    {quota.models.map(m => <section key={m.id} className="ql-model" aria-label={m.name}>
      <h3>{m.name}</h3>
      <Row name="Now" x={m.now} now={now} />
      <Row name="This week" x={m.week} now={now} />
    </section>)}
    {quota.at !== undefined && <p className="ql-dim">Read at {clock(quota.at)}.</p>}
  </>
}

export function QuotaDialog({ onClose }: QuotaDialogProps) {
  const ref = useRef<HTMLDialogElement>(null), now = useNow()
  const [quota, setQuota] = useState<MemberQuota>(), [failed, setFailed] = useState(false)
  const read = () => {
    setFailed(false)
    fetch("/quota").then(async r => { if (!r.ok) throw new Error(); setQuota(await r.json() as MemberQuota) }).catch(() => setFailed(true))
  }
  // Ichor reads it once for all and sends each change here.
  useEffect(() => onQuota(q => { if ("left" in q) { setQuota(q.left); setFailed(false) } }), [])
  useEffect(() => {
    const d = ref.current
    if (d && !d.open) try { d.showModal() } catch {}
    read()
    return () => { if (d?.open) d.close() }
  }, [])
  return createPortal(<dialog ref={ref} className="ql-dialog" aria-label="Quota" onCancel={e => { e.preventDefault(); onClose() }} onClick={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="ql-body">
      <header><h2>What is left of the models</h2><Button kind="quiet" onClick={onClose}>Close</Button></header>
      {quota ? <QuotaLeft quota={quota} now={now} />
        : failed ? <><p role="alert">Ichor is not reachable right now.</p><Button kind="main" onClick={read}>Try again</Button></>
        : <p className="ql-dim" role="status">Looking…</p>}
    </div>
  </dialog>, document.body)
}
