import { proveKey } from "./proof-scope.ts"
import { all } from "./store.ts"
import type { Proof, ProofRun, Prove } from "./types.ts"

/** Start the longest known commands first when they cannot all fit. A timing is
 * only a scheduling hint. It never substitutes for proof on the requested tree. */
export function orderProofs(project: string, wants: Prove[], rest: number[], slots: number, previous: readonly Proof[] = []) {
  if (rest.length < 2 || rest.reduce((n, i) => n + (wants[i]!.before ? 2 : 1), 0) <= slots) return
  const latest = new Map<string, ProofRun>()
  const keys = new Set(rest.map(i => proveKey(wants[i]!)))
  function measure(proofs: readonly Proof[]) {
    for (const { what, now } of proofs) {
      if (!what.run || !now || now.error || !(now.ms > 0)) continue
      const key = proveKey(what)
      if (keys.has(key) && now.at > (latest.get(key)?.at ?? 0)) latest.set(key, now)
    }
  }
  measure(previous)
  for (const q of all("quest")) if (q.project === project && q.proofs) measure(q.proofs)
  const duration = (i: number) => latest.get(proveKey(wants[i]!))?.ms ?? 0
  rest.sort((a, b) => duration(b) - duration(a))
}
