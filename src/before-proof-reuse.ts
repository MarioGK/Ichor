/** Reuses already-verified pre-Angel `before: true` comparison failures during landing across any language or workspace so old code is not rebuilt twice. */
import { isInconclusiveRun } from "./proof-evidence.ts"
import { proveKey } from "./proof-scope.ts"
import type { Proof, Prove } from "./types.ts"

const sameFiles = (expected: readonly string[] | undefined, actual: readonly { path: string }[] | undefined) => {
  const a = [...new Set(expected ?? [])].sort()
  const b = [...new Set((actual ?? []).map(f => f.path))].sort()
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/** True when `proofs` already holds a conclusive failing `before` run for this exact command, files and base. */
export function hasVerifiedBefore(proofs: readonly Proof[] | undefined, what: Prove, base?: string, taskN?: number): boolean {
  if (!what.before || !what.run || !proofs?.length) return false
  const expected = what.exit ?? 0
  const key = proveKey(what)
  return proofs.some(pr => {
    if (taskN !== undefined && pr.n !== undefined && pr.n !== taskN) return false
    if (!pr.what.before || proveKey(pr.what) !== key) return false
    const run = pr.before
    if (!run || !run.out || !run.tree || !run.commit || run.code === null || run.code === expected) return false
    if (isInconclusiveRun(run, expected)) return false
    if (!sameFiles(what.files, run.files)) return false
    if (base && base !== "main" && run.commit !== base && run.requested !== base) return false
    return true
  })
}
