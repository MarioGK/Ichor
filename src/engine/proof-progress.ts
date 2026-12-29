import { read } from "../media.ts"
import { proofWaitSentences } from "../proof-waits.ts"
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

export const evidenceWait = { wait: proofWaitSentences["workshop:output"], cause: "room" as const }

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
