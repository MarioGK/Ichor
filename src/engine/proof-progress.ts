/** The progress display is written before the workshop has prepared a checkout.
 * Keep an already completed side of an interrupted comparison through that
 * write. The runner still checks the execution key and copied file manifest
 * against a fresh checkout. This function never issues a verdict. */
import { read } from "../media.ts"
import { proofWaitSentences } from "../proof-waits.ts"
import type { nativeRelease } from "../release-checks.ts"
import { canReuseCachedRun } from "../proof-evidence.ts"
import { proveKey } from "../proof-scope.ts"
import type { Joined } from "../together.ts"
import type { Proof, ProofRun } from "../types.ts"

export function keepProgress(next: Proof, prior: Proof | undefined, j: Joined, base?: string): Proof {
  if (next.state !== "runs" || !prior || (prior.state !== "runs" && prior.state !== "ok") ||
      prior.id !== next.id || prior.n !== next.n || prior.repo !== next.repo || !next.what.run ||
      proveKey(next.what) !== proveKey(prior.what) || next.what.minutes !== prior.what.minutes ||
      !!next.what.before !== !!prior.what.before ||
      JSON.stringify(next.what.files ?? []) !== JSON.stringify(prior.what.files ?? [])) return next
  const { now, before } = prior
  const expectedExit = next.what.exit ?? 0
  const keepNow = !next.now && now?.out && now.key && now.requested === j.head && now.commit === j.head &&
    now.comparisonMain === j.main && now.code === expectedExit &&
    canReuseCachedRun(now, { role: "now", tree: j.tree, files: [], expectedExit })
  const keepBefore = !next.before && next.what.before && before?.out && before.key && base && before.commit === base &&
    before.requested === base && before.from === j.head && before.comparisonMain === j.main &&
    canReuseCachedRun(before, { role: "before", tree: before.tree, files: before.files ?? [], expectedExit })
  return { ...next, ...(keepNow && { now }), ...(keepBefore && { before }) }
}

/** A generated release check can get a new P number when the plan is rebuilt.
 * Carry only an unambiguous receipt for the same command and part. The full
 * release still needs its own original verdict and candidate validation. */
export function keepReleaseProgress(next: Proof, previous: Proof[] | undefined, j: Joined, base: string | undefined,
    native: Native) {
  if (next.state !== "runs" || !previous) return next
  const matching = previous.filter(pr => pr.what.run === next.what.run && pr.repo === next.repo && pr.n === next.n &&
    pr.what.minutes === next.what.minutes && JSON.stringify(pr.what.files ?? []) === JSON.stringify(next.what.files ?? []))
  if (matching.length !== 1) return next
  const prior = matching[0]!
  if (native.key(next.what)) return !next.now && native.valid(previous, j) ? { ...prior, id: next.id } : next
  return keepProgress(next, { ...prior, id: next.id }, j, base)
}

type Native = NonNullable<ReturnType<typeof nativeRelease>>
export const evidenceWait = { wait: proofWaitSentences["workshop:output"], cause: "room" as const }

/** A temporary storage failure is different from a missing or torn log.
 * The same raw output may serve several checks, so fetch it only once. */
export function proofLogs(project: string, readFile = read) {
  const logs = new Map<string, Promise<string | undefined>>()
  return (run?: ProofRun) => {
    const id = run?.out
    if (!id) return Promise.resolve("")
    if (!logs.has(id)) logs.set(id, readFile(id).then(file => {
      if (!file || file.doc.id !== id || file.doc.project !== project || file.doc.by !== "ichor" ||
          file.bytes.length !== file.doc.size) return ""
      return new TextDecoder().decode(file.bytes)
    }, () => undefined))
    return logs.get(id)!
  }
}

/** A native receipt can survive another checkout wait only when its release
 * marker also exists in the stored output from this project. */
export async function releaseEvidence(project: string, native: Native, quests: { proofs?: Proof[] }[], j: Joined) {
  if (!quests.every(q => native.valid(q.proofs, j))) return false
  const logOf = proofLogs(project)
  for (const q of quests) {
    const run = q.proofs!.find(pr => native.key(pr.what))!.now!
    const log = await logOf(run)
    if (log === undefined) return evidenceWait
    if (!log.trimEnd().endsWith("\n" + run.last)) return false
  }
  return true
}
