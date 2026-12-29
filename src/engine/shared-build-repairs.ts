/** Several checks can be blocked by the same compiler error. Group identical
 * compiler diagnostics into one repair without losing individual proof records. */
import { sourceDiagnostics } from "../compile-failure.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { ICHOR_TSC_ID } from "../ichor-typecheck.ts"
import { read } from "../media.ts"
import { checksAll } from "../proof-comparison.ts"
import { formatProofText, isInconclusiveRun } from "../proof-evidence.ts"
import { hide } from "../secret.ts"
import type { Project, Proof } from "../types.ts"
import { proofLogs } from "./proof-progress.ts"

export type RepairItem = { text: string; output?: boolean; n?: number; repo?: string; sharedCompiler?: boolean; diagnostics?: string[] }

async function compilerDiagnosticsOf(commit: string, pr: Proof, logOf: ReturnType<typeof proofLogs>) {
  const run = pr.now
  if (!run || pr.repo || pr.what.repo || (pr.what.exit ?? 0) !== 0 || run.code !== 1 ||
      run.commit !== commit || run.requested !== commit || !sameGitObjectFormat(commit, run.tree) ||
      run.from || run.files || isInconclusiveRun(run)) return
  const log = await logOf(run)
  if (!log) return
  const sep = log.indexOf("\n\n")
  const body = sep >= 0 ? log.slice(sep + 2) : log
  const diagnostics = sourceDiagnostics(body)
  return diagnostics?.length ? diagnostics.map(line => hide(line)) : undefined
}

export async function repairAssignments(p: Project, commit: string | undefined, bad: Proof[], repo?: string) {
  // Read each log once, even when both a report excerpt and the complete
  // compiler section are needed. Do not borrow evidence from another project.
  const files = new Map<string, ReturnType<typeof read>>()
  const readOnce: typeof read = id => {
    if (!files.has(id)) files.set(id, read(id).then(file => file?.doc.project === p.id && file.doc.id === id &&
      file.doc.by === "ichor" && file.bytes.length === file.doc.size ? file : undefined))
    return files.get(id)!
  }
  const budget = Math.max(400, Math.floor(6_000 / bad.length))
  const texts = await Promise.all(bad.map(async pr =>
    await formatProofText(pr, pr.id === ICHOR_TSC_ID ? 6_000 : budget, readOnce) || pr.why || "Proof failed."))
  const items = new Map<Proof, RepairItem>()
  for (const [i, pr] of bad.entries()) {
    items.set(pr, { text: texts[i]!, output: true, sharedCompiler: pr.id === ICHOR_TSC_ID,
      ...((repo || pr.repo) && { repo: repo || pr.repo }),
      n: pr.id === ICHOR_TSC_ID || checksAll(pr.what.run ?? "") ? undefined : pr.n })
  }
  if (commit && !repo && bad.length >= 2) {
    const logOf = proofLogs(p.id, readOnce)
    const groups = new Map<string, { proofs: Proof[]; diagnostics: string[] }>()
    for (const pr of bad) {
      if (pr.id === ICHOR_TSC_ID) continue
      const diagnostics = await compilerDiagnosticsOf(commit, pr, logOf)
      if (!diagnostics) continue
      const sig = JSON.stringify(diagnostics)
      const entry = groups.get(sig) ?? { proofs: [], diagnostics }
      entry.proofs.push(pr)
      groups.set(sig, entry)
    }
    for (const { proofs, diagnostics } of groups.values()) {
      if (proofs.length < 2) continue
      const text = `One failed build blocked ${proofs.length} checks. Repair the compiler errors and rerun all checks.\n${diagnostics.join("\n")}`
      items.set(proofs[0]!, { text, output: true, sharedCompiler: true, diagnostics })
      for (const pr of proofs.slice(1)) items.delete(pr)
    }
  }
  return { texts, items: [...items.values()] }
}
