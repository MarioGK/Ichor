/** Which earlier faults the next Angel must still answer for. */
import type { Kept } from "./engine/kept.ts"
import { sameGitObjectFormat } from "./git-object-format.ts"
import { isInconclusiveRun, verdict } from "./proof-evidence.ts"
import { proofCachePrefix, proofShell } from "./proof-shell.ts"
import type { Finding, Proof } from "./types.ts"

type Evidence = Partial<Pick<Kept, "n" | "commit" | "provedCommit" | "tested" | "proofs" | "repos" | "findings">>

/** A display ID alone can be reassigned when the plan changes. No raw command is copied to a finding. */
function identity(pr: Proof) {
  const w = pr.what
  if (!pr.id || !w.run?.trim() || w.before || pr.before || w.files?.length || w.page || w.picture ||
      (w.exit ?? 0) !== 0 || pr.repo || w.repo) return
  return Bun.CryptoHasher.hash("sha256", JSON.stringify([pr.id, pr.n, w.run, w.minutes ?? null]), "hex")
}

/** Only testFailed may stamp a failed check. A review can quote the very same text. */
export function recordFailedChecks(findings: Finding[], bad: Proof[], texts: string[], round: number) {
  for (const [i, pr] of bad.entries()) {
    const tag = identity(pr), run = pr.now
    if (!tag || pr.state !== "bad" || !run || !run.key || run.code === 0 || isInconclusiveRun(run) ||
        !sameGitObjectFormat(run.commit, run.tree) || run.requested !== run.commit ||
        texts.indexOf(texts[i]!) !== texts.lastIndexOf(texts[i]!) || bad.filter(p => p.what.run === pr.what.run).length !== 1) continue
    const f = findings.find(f => f.open && f.weight === "must" && !f.wishes?.length &&
      f.rounds.at(-1) === round && f.text === texts[i])
    if (f) f.failedCheck = tag
  }
}

/** Command evidence must be for the current branch or the exact tested join containing it. */
export function verifiedChecks(q: Evidence): Map<string, string> {
  const checks = new Map<string, string>(), { tested, proofs = [] } = q
  if (!q.commit || q.provedCommit !== q.commit || !tested || !q.n || !Array.isArray(tested.with) ||
      !tested.with.includes(q.n) || !sameGitObjectFormat(q.commit, tested.commit, tested.tree) ||
      (q.repos && Object.keys(q.repos).length > 1)) return checks
  const ids = new Set<string>(), commands = new Set<string>()
  const ambiguous = new Set<string>()
  for (const pr of proofs) {
    if (ids.has(pr.id)) ambiguous.add(pr.id)
    ids.add(pr.id)
    if (pr.what.run) {
      if (commands.has(pr.what.run)) ambiguous.add(pr.what.run)
      commands.add(pr.what.run)
    }
  }
  for (const pr of proofs) {
    const tag = identity(pr), run = pr.now
    if (!tag || ambiguous.has(pr.id) || ambiguous.has(pr.what.run!) || pr.state !== "ok" ||
        !run || !run.key || !run.key.startsWith(proofCachePrefix(proofShell(pr.what.run!))) ||
        run.commit !== tested.commit || run.requested !== tested.commit || run.tree !== tested.tree ||
        run.comparisonMain !== tested.base || run.files?.length || run.from || verdict(pr.what, run).state !== "ok") continue
    checks.set(pr.id, tag)
  }
  return checks
}

export function openBlockers(q: Evidence): Finding[] {
  const open = (q.findings ?? []).filter(f => f.open && f.weight === "must")
  if (!open.some(f => f.failedCheck)) return open
  const passed = new Set(verifiedChecks(q).values())
  return open.filter(f => !f.failedCheck || f.wishes?.length || !passed.has(f.failedCheck))
}
