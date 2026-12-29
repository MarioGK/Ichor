/** The controller can restart while the worker is still compiling.
 * A short grace period protects placement only. Proof is always read
 * and verified again by the normal runner. */
import { busyProof, plannedBuild } from "./proof-build.ts"
import type { Quest, Server } from "./types.ts"

type Saved = Quest & { trying?: { server?: string; commits: string }; provedCommit?: string }

export const proofServer = (q: Saved) => q.trying?.server

export function proofHandoff(q: Saved, s: Server | undefined, now: number, began: { from: number; ms: number }, busy = false) {
  const r = s?.rented
  if (!s?.on || !r?.instance || r.state !== "awake" || r.drain || !r.shop || r.recoveryUntil !== undefined ||
      r.project !== q.project || q.state !== "judging" || q.wait?.owner || q.judge || q.provedCommit || !q.commit ||
      q.trying?.server !== s.id || q.trying.commits !== `${q.n} ${q.commit}`) return
  const last = q.events?.at(-1)
  const waiting = last?.what === "waits" && last.cause === "room" && q.wait?.key === "workshop:candidate" &&
    last.why === busyProof(s.id, "@busy-reason candidate").wait
  const start = waiting ? q.events?.at(-2) : last
  if (start?.what !== "step" || start.step !== "test" || start.server !== s.id ||
      !(r.made <= start.at && start.at <= now) || !q.proofs?.some(pr => {
        const build = pr.state === "runs" && pr.what.run && plannedBuild(pr.what.run)
        return build === "dotnet" || build === "bryta-startup"
      })) return
  if (waiting) return last.at >= start.at && last.at <= now && now - last.at < began.ms ? "locked" : undefined
  if (busy) return "active"
  // The maximum check takes 30 minutes plus the worker's transport allowance.
  if (start.at <= began.from && now - began.from < began.ms && now - start.at < 35 * 60_000) return "restart"
}
