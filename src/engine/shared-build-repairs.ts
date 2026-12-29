/** Several Bryta checks can be blocked by one compiler error. Group the work,
 * never the proof records, old-code comparisons or individual findings. */
import { sourceDiagnostics } from "../compile-failure.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { ICHOR_TSC_ID } from "../ichor-typecheck.ts"
import { read } from "../media.ts"
import { checksAll } from "../proof-comparison.ts"
import { formatProofText, isInconclusiveRun } from "../proof-evidence.ts"
import { hide } from "../secret.ts"
import { readSections } from "../shared-check-log.ts"
import { ownRun, sharedChecks } from "../shared-checks.ts"
import type { Project, Proof } from "../types.ts"
import { proofLogs } from "./proof-progress.ts"

export type RepairItem = { text: string; output?: boolean; n?: number; repo?: string; sharedCompiler?: boolean; diagnostics?: string[] }
const splitKey = /^(literal-[0-9a-f]{64})#[0-9a-f]{16}$/

async function blockedTogether(p: Project, commit: string, group: Proof[], key: string, logOf: ReturnType<typeof proofLogs>) {
  const first = group[0]!.now!
  if (group.length < 2 || !sameGitObjectFormat(commit, first.tree, first.comparisonMain) ||
      !first.server || !Number.isSafeInteger(first.at) || first.at <= 0) return
  const unit = sharedChecks(p, group.map(pr => pr.what), group.map(pr => pr.before?.commit))?.[0]
  if (!unit || unit.checks.length !== group.length) return
  let common: string | undefined
  for (const check of unit.checks) {
    const pr = group[check.at]!, run = pr.now!
    if (pr.repo || pr.what.repo || (pr.what.exit ?? 0) !== 0 || check.parts[0] !== "build" ||
        run.commit !== commit || run.requested !== commit || run.tree !== first.tree || run.comparisonMain !== first.comparisonMain ||
        run.server !== first.server || run.at !== first.at || run.from || run.files || run.code !== 1 || isInconclusiveRun(run)) return
    const log = await logOf(run)
    if (!log) return
    const codes = new Map(check.parts.map(name => [name, 1]))
    const split = ownRun(unit, check, codes, { ...run, key }, log)
    const header = `$ ${pr.what.run!.replace(/\r?\n/g, " ")}\nexit 1 · ${(run.ms / 1000).toFixed(1)}s · ${run.server} · ${commit.slice(0, 8)}`
    if (split.lost || split.run.key !== run.key || split.run.ms !== run.ms || split.run.last !== run.last ||
        log !== `${header}\n\n${split.text}\n`) return
    const sections = readSections(split.text, codes), build = sections.get("build")
    if (!build?.note?.startsWith("failure ") || (common !== undefined && common !== build.text)) return
    for (const name of check.parts.slice(1)) {
      if (sections.get(name)?.text !== `== ${name} exit 1, 0s\n  Not run: the build failed.`) return
    }
    common = build.text
  }
  const diagnostics = common && sourceDiagnostics(common.slice(common.indexOf("\n") + 1))
  if (!diagnostics) return
  return diagnostics.map(line => hide(line))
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
  const items = new Map<Proof, RepairItem>(), groups = new Map<string, Proof[]>()
  for (const [i, pr] of bad.entries()) {
    items.set(pr, { text: texts[i]!, output: true, sharedCompiler: pr.id === ICHOR_TSC_ID,
      ...((repo || pr.repo) && { repo: repo || pr.repo }),
      n: pr.id === ICHOR_TSC_ID || checksAll(pr.what.run ?? "") ? undefined : pr.n })
    const key = pr.now && splitKey.exec(pr.now.key)?.[1]
    if (key) groups.set(key, [...groups.get(key) ?? [], pr])
  }
  if (commit && !repo) {
    const logOf = proofLogs(p.id, readOnce)
    for (const [key, group] of groups) {
      const diagnostics = await blockedTogether(p, commit, group, key, logOf)
      if (!diagnostics) continue
      const text = `One failed build blocked ${group.length} checks. Repair the compiler errors and rerun all checks.\n${diagnostics.join("\n")}`
      items.set(group[0]!, { text, output: true, sharedCompiler: true, diagnostics })
      for (const pr of group.slice(1)) items.delete(pr)
    }
  }
  return { texts, items: [...items.values()] }
}
