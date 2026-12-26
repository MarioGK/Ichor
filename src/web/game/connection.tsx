import type { Outage } from "../connection.ts"
import { retryConnection } from "../live.ts"
import { Button } from "./kit.tsx"

export function connectionReason(outage?: Outage) {
  if (outage?.offline) return "This device is offline."
  if (outage?.status === 400) return "Live updates disconnected."
  if (outage?.status && outage.status >= 500) return `Ichor unavailable (HTTP ${outage.status}).`
  return "No connection to Ichor."
}

export function ConnectionBar({ outage }: { outage?: Outage }) {
  const time = outage?.last && new Date(outage.last)
  return <section className="gt-connection" aria-label="Connection">
    <div className="gt-notice-body" role="status">
      <strong>{connectionReason(outage)} Retrying…</strong>
      <span>{time ? <>Last update <time dateTime={time.toISOString()}>{time.toLocaleString(undefined, {
        month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      })}</time>.</> : "Showing the last update."}</span>
      <span className="gt-notice-sub">Reading, local search and draft messages still work.</span>
    </div>
    <Button kind="quiet" size="sm" onClick={retryConnection}>Retry</Button>
  </section>
}
