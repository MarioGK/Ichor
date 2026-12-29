/** A shared build is a unit of work, never a verdict on an individual check.
 * Keep only the raw receipts while a sibling is unfinished. A split receipt
 * has its own key and cannot stand in for the original run. */
import { evidenceWait } from "./proof-progress.ts"
import { compileFailure, type Origin } from "../compile-failure.ts"
import { isInconclusiveRun } from "../proof-evidence.ts"
import { readSections } from "../shared-check-log.ts"
import { stepCodes, type SharedRun } from "../shared-checks.ts"
import type { Proof, ProofRun } from "../types.ts"

export type SharedProgress = { index: number; run: ProofRun; failure?: string; revision?: string }[]
export type SharedCheckpoint = {
  revision?: string
  previous?: SharedProgress
  save: (receipts?: SharedProgress) => void
  origin?: (server: string) => Origin | undefined
  storedOrigin?: (server: string) => Origin | undefined
}

type Candidate = { head: string; tree: string; main: string }

function complete(unit: SharedRun, run: ProofRun, j: Candidate) {
  if (!run.key || run.key.includes("#") || !run.out || !run.tree || isInconclusiveRun(run)) return
  return stepCodes(unit, run, unit.role === "now"
    ? { commit: j.head, tree: j.tree, main: j.main }
    : { commit: unit.base!, main: j.main, from: j.head })
}

export async function sharedProgress(units: SharedRun[], j: Candidate, logOf: (run: ProofRun) => Promise<string | undefined>,
    checkpoint: SharedCheckpoint | undefined, fresh: boolean) {
  const kept = new Map<number, SharedProgress[number]>()
  const preserved = new Map<number, SharedProgress[number]>()
  const proofs: Proof[] = []
  const origin = fresh ? undefined : checkpoint?.origin
  const storedOrigin = fresh ? undefined : checkpoint?.storedOrigin
  const observed = new WeakMap<ProofRun, string>()
  // A failed candidate is available only to this exact invocation, after
  // checkout. Never put it in the collection of reusable passing runs.
  let prior: (() => ProofRun | undefined) | undefined
  const previous = checkpoint?.previous ?? []
  const unique = previous.filter(r => r.index === 0).length === 1
  for (const entry of previous) {
    if (fresh && (!checkpoint?.revision || entry.revision !== checkpoint.revision || entry.failure)) continue
    const { index, run, failure } = entry
    const unit = units[index]
    if (!unit) continue
    const codes = complete(unit, run, j)
    if (!codes) continue
    if (unit.role === "now" && run.code !== 0 && (!origin || !failure || index !== 0 || !unique)) continue
    const log = await logOf(run)
    if (log === undefined) return evidenceWait
    if (unit.role === "now" && run.code !== 0) {
      const valid = () => failure && compileFailure(unit, run, codes, log, origin?.(run.server)) === failure ? run : undefined
      if (valid()) {
        prior = valid
        kept.set(index, entry)
        continue
      }
      // Keep a still-valid failure from another worker tier or rental across a
      // temporary bounce or lock handoff, without exposing it for reuse here.
      const other = storedOrigin?.(run.server)
      if (other && compileFailure(unit, run, codes, log, other) === failure) {
        preserved.set(index, entry)
      }
      continue
    } else {
      if (!log.includes(`\nBryta start ${unit.digest}\n`) || !log.trimEnd().endsWith("\n" + run.last) ||
          readSections(log, codes).size !== codes.size) continue
      proofs.push({ id: `shared-${index}`, what: unit.what, state: "runs", [unit.role]: run })
    }
    kept.set(index, entry)
  }
  const save = () => checkpoint?.save([...kept.values(), ...preserved.values()])
  if (kept.size + preserved.size !== previous.length) save()
  const onUpdate = (batch: Proof[]) => {
    if (!checkpoint) return
    let changed = false
    for (const [index, unit] of units.entries()) {
      const run = batch[index]?.[unit.role]
      if (!run || run.out === kept.get(index)?.run.out) continue
      if (kept.get(index)?.failure || preserved.has(index)) {
        kept.delete(index)
        preserved.delete(index)
        prior = undefined
        changed = true
      }
      const codes = complete(unit, run, j)
      if (!codes) continue
      if (unit.role === "now" && run.code !== 0) {
        const log = observed.get(run)
        const failure = log && compileFailure(unit, run, codes, log, origin?.(run.server))
        if (!failure) continue
        kept.set(index, { index, run, failure })
      } else kept.set(index, { index, run, ...(fresh && checkpoint.revision && { revision: checkpoint.revision }) })
      changed = true
    }
    if (changed) save()
  }
  // The saved run is copied when it is used again. Its log identifies it.
  const certain = (run: ProofRun) => {
    if (run.cache === "store") return !!run.out && prior?.()?.out === run.out
    const unit = units[0], log = observed.get(run), codes = unit && complete(unit, run, j)
    return !!log && !!codes && !!compileFailure(unit, run, codes, log, origin?.(run.server))
  }
  const sourceFailure = origin && {
    certain,
    record: (run: ProofRun, log: string) => {
      observed.set(run, log)
      // A rental normally publishes a failed run only after the other side
      // finishes. Keep a verified compiler failure before that side can wait
      // or the controller can restart. This never publishes a verdict.
      const unit = units[0], codes = unit && complete(unit, run, j)
      const failure = unit && codes && compileFailure(unit, run, codes, log, origin(run.server))
      if (!failure || kept.get(0)?.run.out === run.out) return
      kept.set(0, { index: 0, run, failure })
      preserved.delete(0)
      prior = undefined
      save()
    },
    previous: () => prior?.(),
  }
  return { proofs, onUpdate, sourceFailure }
}
