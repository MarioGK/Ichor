import type { Quest } from "./types.ts"

/** A shared workshop cutoff must not keep returning the same missing evidence to the Angel. */
export function angelProofMinutes(group: readonly Pick<Quest, "asked" | "proofs">[], landing: boolean) {
  const requested = new Set<string>()
  if (landing || group.length !== 1) return requested
  const q = group[0]!
  const ids = new Set(q.asked?.flatMap(a => a.there ? [] : a.proofs ?? []))
  for (const p of q.proofs ?? []) {
    if (ids.has(p.id) && p.what.run && p.what.minutes) requested.add(p.what.run)
  }
  return requested
}

type Pending = Pick<Quest, "n" | "commit" | "asked" | "proofs" | "events"> & { trying?: { commits: string } }

/** Only count starts of the same unfinished review, never an earlier candidate or repair. */
export function overdueAngelProof(group: readonly Pending[], now: number): boolean {
  const q = group[0]
  if (!q?.commit || group.length !== 1 || q.trying?.commits !== `${q.n} ${q.commit}`) return false
  const requested = angelProofMinutes(group, false)
  const longest = Math.max(0, ...(q.proofs ?? []).map(p =>
    p.state === "runs" && p.what.run && requested.has(p.what.run) ? p.what.minutes ?? 0 : 0))
  if (!longest) return false
  let starts = 0
  const events = q.events ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.what === "on" || e.what === "waits") continue
    if (e.what !== "step" || e.step !== "test") break
    if (++starts >= 2 && now - e.at >= longest * 60_000) return true
  }
  return false
}
