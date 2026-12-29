/** Which earlier faults the next Angel must still answer for. */
import { hide } from "./secret.ts"
import type { Finding, Quest } from "./types.ts"

/** Ichor wrote this fault from its own failed check, and the same check passes now. Only its recorded result decides, never a claim. */
function answeredByProof(f: Finding, proofs: Quest["proofs"]): boolean {
  const [head, result] = f.text.split("\n", 2)
  if (!head?.startsWith("$ ") || !result?.startsWith("Now: ")) return false
  return !!proofs?.some(pr => pr.state === "ok" && !!pr.now && !!pr.what.run && head === `$ ${hide(pr.what.run).replace(/\r?\n/g, " ")}`)
}

export const openBlockers = (q: Pick<Quest, "findings" | "proofs">): Finding[] =>
  (q.findings ?? []).filter(f => f.open && f.weight === "must" && !answeredByProof(f, q.proofs))
