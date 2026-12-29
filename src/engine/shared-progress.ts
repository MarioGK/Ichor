/** A shared build is a unit of work, never a verdict on an individual check.
 * Keep only the raw receipts while a sibling is unfinished. A split receipt
 * has its own key and cannot stand in for the original run. */
import { evidenceWait } from "./proof-progress.ts"
import { isInconclusiveRun } from "../proof-evidence.ts"
import { readSections } from "../shared-check-log.ts"
import { stepCodes, type SharedRun } from "../shared-checks.ts"
import type { Proof, ProofRun } from "../types.ts"

export type SharedProgress = { index: number; run: ProofRun }[]
export type SharedCheckpoint = { previous?: SharedProgress; save: (receipts?: SharedProgress) => void }

type Candidate = { head: string; tree: string; main: string }

function complete(unit: SharedRun, run: ProofRun, j: Candidate) {
  if (!run.key || run.key.includes("#") || !run.out || !run.tree || isInconclusiveRun(run)) return
  if (unit.role === "now" && run.code !== 0) return
  return stepCodes(unit, run, unit.role === "now"
    ? { commit: j.head, tree: j.tree, main: j.main }
    : { commit: unit.base!, main: j.main, from: j.head })
}

export async function sharedProgress(units: SharedRun[], j: Candidate, logOf: (run: ProofRun) => Promise<string | undefined>,
    checkpoint: SharedCheckpoint | undefined, fresh: boolean) {
  const kept = new Map<number, ProofRun>()
  const proofs: Proof[] = []
  if (!fresh) for (const { index, run } of checkpoint?.previous ?? []) {
    const unit = units[index]
    if (!unit) continue
    const codes = complete(unit, run, j)
    if (!codes) continue
    const log = await logOf(run)
    if (log === undefined) return evidenceWait
    if (!log.includes(`\nBryta start ${unit.digest}\n`) || !log.trimEnd().endsWith("\n" + run.last) ||
        readSections(log, codes).size !== codes.size) continue
    // The ordinary runner still prepares the checkout, compares its execution
    // key, tree and copied blobs, then the normal split checks every section.
    proofs.push({ id: `shared-${index}`, what: unit.what, state: "runs", [unit.role]: run })
    kept.set(index, run)
  }
  const save = () => checkpoint?.save([...kept].map(([index, run]) => ({ index, run })))
  if (kept.size !== (checkpoint?.previous?.length ?? 0)) save()
  const onUpdate = (batch: Proof[]) => {
    if (!checkpoint) return
    let changed = false
    for (const [index, unit] of units.entries()) {
      const run = batch[index]?.[unit.role]
      if (!run || run.out === kept.get(index)?.out || !complete(unit, run, j)) continue
      kept.set(index, run)
      changed = true
    }
    if (changed) save()
  }
  return { proofs, onUpdate }
}
