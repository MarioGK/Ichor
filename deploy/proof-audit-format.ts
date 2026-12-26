/**
 * Sanitized plain-text formatter for `deploy/proof-audit.ts`.
 * Labels active and retired historical proof records separately and hides all secrets.
 */
import { formatCacheSource, formatRunStatus } from "../src/proof-evidence.ts"
import { hide } from "../src/secret.ts"
import type {
  AuditedDeclaration,
  AuditedLog,
  AuditedRun,
  AuditedStoredProof,
  GuestAuditReport,
  ProofAuditReport,
} from "./proof-audit.ts"

function fmtRunLines(label: string, r: AuditedRun): string[] {
  const status = formatRunStatus(r)
  const cache = formatCacheSource(r) ?? "legacy/unknown"
  const flags = [
    r.inconclusive ? "INCONCLUSIVE" : "",
    r.legacyBefore ? "LEGACY_NO_PROVENANCE" : "",
  ].filter(Boolean).join(", ")
  const lines = [
    `  ${label}: ${status} in ${(r.ms / 1000).toFixed(1)}s on ${r.server}${flags ? ` [${flags}]` : ""}`,
    `    key: ${r.key}`,
    `    requested: ${r.requested ?? "(unrecorded)"} | actual: ${r.commit} | tree: ${r.tree}`,
    `    cache: ${cache} | reused: ${r.reused === undefined ? "(unrecorded)" : String(r.reused)}${r.out ? ` | media: ${r.out}` : ""}`,
  ]
  if (r.from) lines.push(`    copied from: ${r.from}`)
  if (r.files !== undefined) {
    const manifest = r.files.length
      ? r.files.map(f => (f.blob ? `${f.path}@${f.blob.slice(0, 12)}` : `${f.path}@(missing)`)).join(", ")
      : "(none)"
    lines.push(`    files: ${manifest}`)
  }
  if (r.error) lines.push(`    error: ${r.error}`)
  if (r.inconclusiveWhy) lines.push(`    inconclusive why: ${r.inconclusiveWhy}`)
  if (r.last) lines.push(`    last: ${r.last}`)
  return lines
}

function fmtLogLines(label: string, log: AuditedLog, indent: string): string[] {
  const meta = log.mediaId ? ` (${log.mediaId}${log.missing ? ", missing" : ""})` : ""
  const body = log.text
    ? log.text.split("\n").map(l => `${indent}  ${l}`).join("\n")
    : `${indent}  (no output)`
  return [`${indent}${label}${meta}:`, body]
}

function fmtDeclarations(items: readonly AuditedDeclaration[]): string[] {
  if (!items.length) return ["  (none)"]
  const lines: string[] = []
  for (const d of items) {
    const tag = d.retired ? " [RETIRED]" : ""
    lines.push(`  - T${d.taskN} [${d.role}, ${d.taskState}] (${d.taskId}) via ${d.source}${d.proofId ? `:${d.proofId}` : ""}${tag} | taskBase: ${d.taskBase ?? "(none)"}`)
    if (d.what.run) lines.push(`    cmd: $ ${d.what.run}`)
    lines.push(`    before: ${Boolean(d.what.before)} | files: ${d.what.files?.length ? d.what.files.join(", ") : "(none)"}${d.state ? ` | state: ${d.state}` : ""}`)
    if (d.why) lines.push(`    why: ${d.why}`)
    if (d.now) lines.push(...fmtRunLines("now", d.now))
    if (d.before) lines.push(...fmtRunLines("before", d.before))
    if (d.logs?.old) lines.push(...fmtLogLines("Old log", d.logs.old, "    "))
    if (d.logs?.new) lines.push(...fmtLogLines("New log", d.logs.new, "    "))
  }
  return lines
}

function fmtStoredProofs(items: readonly AuditedStoredProof[]): string[] {
  if (!items.length) return ["  (none)"]
  const lines: string[] = []
  for (const sp of items) {
    const tag = sp.retired ? " [RETIRED]" : ""
    lines.push(`  ${sp.id}${tag} (task: ${sp.n !== undefined ? `T${sp.n}` : "none"}, state: ${sp.state})`)
    if (sp.what.run) lines.push(`  command: $ ${sp.what.run}`)
    lines.push(`  before: ${Boolean(sp.what.before)} | files: ${sp.what.files?.length ? sp.what.files.join(", ") : "(none)"}`)
    if (sp.why) lines.push(`  stored why: ${sp.why}`)
    if (sp.verdictNow) lines.push(`  current verdict: ${sp.verdictNow.state}${sp.verdictNow.why ? ` — ${sp.verdictNow.why}` : ""}`)
    if (sp.now) lines.push(...fmtRunLines("Now", sp.now))
    if (sp.before) lines.push(...fmtRunLines("Before", sp.before))
    if (sp.logs.old) lines.push(...fmtLogLines("Old log", sp.logs.old, "  "))
    if (sp.logs.new) lines.push(...fmtLogLines("New log", sp.logs.new, "  "))
  }
  return lines
}

/** Formats a proof audit report as sanitized plain text, separating active and retired historical records. */
export function formatAuditReport(report: ProofAuditReport | GuestAuditReport): string {
  if (report.guest) {
    return hide(`Quest Q${report.quest.n} (${report.quest.state}) ${report.proofId}: ${report.summary}`)
  }
  const lines: string[] = [
    `Quest Q${report.quest.n} (${report.quest.id}) in ${report.quest.projectName}: ${report.quest.title}`,
    `State: ${report.quest.state} | Round: ${report.quest.round} | Base: ${report.quest.base ?? "(none)"} | Commit: ${report.quest.commit ?? "(none)"}`,
    `Proof ID: ${report.proofId}${report.targetKey ? ` | Key: ${report.targetKey}` : ""}`,
  ]

  lines.push("")
  lines.push("Effective selection (active):")
  if (!report.effective) {
    lines.push("  (no active matching proof entry in collectQuestProofs)")
  } else {
    const e = report.effective
    lines.push(`  ${e.id} (owner task: ${e.n !== undefined ? `T${e.n}` : "none"}, base: ${e.base ?? "(none)"}${e.resolvedBase ? ` -> ${e.resolvedBase}` : ""}${e.after ? ", runs after live" : ""})`)
    if (e.what.run) lines.push(`  command: $ ${e.what.run}`)
    lines.push(`  before: ${Boolean(e.what.before)} | files: ${e.what.files?.length ? e.what.files.join(", ") : "(none)"}`)
    if (e.batch) {
      lines.push(`  planProveAll: before=${Boolean(e.batch.want.before)}, resolvedBase=${e.batch.resolvedBase ?? "(none)"}, first=${e.batch.inFirst}, news=${e.batch.inNews}`)
    }
  }

  lines.push("")
  lines.push(`Matching task declarations (${report.duplicateCount} across ${report.duplicateTasks.length} ${report.duplicateTasks.length === 1 ? "task" : "tasks"}${report.duplicateTasks.length ? `: ${report.duplicateTasks.map(n => `T${n}`).join(", ")}` : ""}):`)
  lines.push(...fmtDeclarations(report.declarations))

  lines.push("")
  lines.push(`Stored quest proof results (${report.storedQuestProofs.length}):`)
  lines.push(...fmtStoredProofs(report.storedQuestProofs))

  if (report.retiredDeclarations.length || report.retiredQuestProofs.length) {
    lines.push("")
    lines.push(`Retired task proof records (${report.retiredDeclarations.length} across ${report.retiredTasks.length} ${report.retiredTasks.length === 1 ? "task" : "tasks"}${report.retiredTasks.length ? `: ${report.retiredTasks.map(n => `T${n}`).join(", ")}` : ""}) [historical, not in active execution]:`)
    lines.push(...fmtDeclarations(report.retiredDeclarations))

    lines.push("")
    lines.push(`Retired quest proof results (${report.retiredQuestProofs.length}) [historical, not in active execution]:`)
    lines.push(...fmtStoredProofs(report.retiredQuestProofs))
  }

  lines.push("")
  lines.push(`Cache key matches in project (${report.cacheMatches.length}):`)
  if (!report.cacheMatches.length) {
    lines.push("  (none)")
  } else {
    for (const m of report.cacheMatches) {
      const tags = [
        m.retired ? "RETIRED" : "",
        m.reused ? `reused:${m.cache ?? "store"}` : (m.cache ?? "legacy"),
        m.inconclusive ? "INCONCLUSIVE" : "",
        m.legacyBefore ? "LEGACY_NO_PROVENANCE" : "",
      ].filter(Boolean).join(", ")
      lines.push(`  - ${m.key.slice(0, 12)}… ${m.where} (${m.side}) commit=${m.commit.slice(0, 8)} code=${m.late ? "timeout" : String(m.code)} [${tags}]`)
    }
  }

  return hide(lines.join("\n"))
}
