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
