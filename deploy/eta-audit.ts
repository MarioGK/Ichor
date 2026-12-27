import { accuracy } from "./eta-accuracy.ts"
import { readEvidence } from "./eta-evidence.ts"
import { auditRows } from "./eta-outcomes.ts"
import { rankDelays } from "./eta-rank.ts"

export async function audit(path?: string) {
  // Only the evidence reader may admit records to either output format.
  const data = await readEvidence(path)
  const rows = auditRows(data)
  const { coverage, groups } = accuracy(rows)
  const { rankings, windows } = rankDelays(data.quests, rows, data.repairs)
  const { source, cutoff, gaps, repairs } = data
  return { source, cutoff, gaps, coverage, groups, rows, rankings, windows, repairs }
}

type Report = Awaited<ReturnType<typeof audit>>

function label(key: string): string {
  return key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]/g, " ").replace(/judging|judge|angel/gi, "Angel")
}

// Keep the evidence codes and exact values visible even in nested breakdowns.
function detail(value: unknown): string {
  if (value == null) return "unavailable"
  if (Array.isArray(value)) return value.map(detail).join(" | ") || "none"
  if (typeof value !== "object") return String(value).replace(/judging|judge|angel/gi, "Angel")
  return Object.entries(value).map(([key, item]) => `${label(key)} ${detail(item)}`).join(", ") || "none"
}

export function formatAudit(report: Report): string {
  const { coverage, rankings } = report
  const lines = [
    "First ETA audit",
    `Source: ${detail(report.source)}`,
    `Cutoff: ${detail(report.cutoff)}`,
    `Missing evidence and uncertainty: ${detail(report.gaps)}`,
    "Reconstructed forecasts cannot establish what the owner saw.",
    `Coverage: ${coverage.total} quests (${detail(coverage.evidence)})`,
    `Missing observed estimates: ${coverage.missingObserved}`,
    `Outcomes and exclusions: ${detail(coverage.outcomes)}`,
    `Unfinished: ${coverage.unfinished}, overdue at midpoint: ${coverage.midOverdue}, overdue at upper bound: ${coverage.highOverdue}`,
    `Evidence gaps: ${detail(coverage.gaps)}`,
    `Uncertainty: ${detail(coverage.uncertainty)}`,
    "",
    "Deadline accuracy by evidence and finish (positive error means late)",
  ]
  if (report.groups.every(group => !group.mid.eligible && !group.high.eligible)) lines.push("No eligible estimates.")
  for (const group of report.groups) {
    lines.push(`${detail(group.evidence)} / ${detail(group.finish)}`)
    for (const [name, bound] of [["Midpoint", group.mid], ["Upper bound", group.high]] as const) {
      const rate = bound.pct == null ? "unavailable" : `${bound.pct}%`
      lines.push(
        `  ${name}: ${bound.hits}/${bound.eligible} hits (${rate})`,
        `    Median signed error (ms): ${detail(bound.medianSignedMs)}`,
        `    Median absolute error (ms): ${detail(bound.medianAbsoluteMs)}`,
        `    Worst overruns: ${detail(bound.worst)}`,
      )
    }
  }

  lines.push("", "Delay rankings by elapsed time and frequency", rankings.interpretation,
    "Midpoint and upper overruns overlap and are included in elapsed time.")
  for (const cohort of ["all", "observed", "reconstructed", "missing", "unfinished"] as const) {
    const rank = rankings[cohort]
    lines.push(`\n${cohort} (${rank.quests} quests)`)
    for (const [title, entries] of [["Elapsed time", rank.byElapsed], ["Frequency", rank.byFrequency]] as const) {
      lines.push(`  ${title}${entries.length ? "" : " — none"}`)
      for (const entry of entries) {
        const refs = entry.repairs.map(n => `Q${n}`).join(", ") || "none"
        lines.push(`    ${detail(entry.cause)}: ${entry.elapsedMs} ms across ${entry.quests} quests`
          + `, midpoint overrun ${entry.midOverrunMs} ms (${entry.midOverrunQuests} quests)`
          + `, upper overrun ${entry.highOverrunMs} ms (${entry.highOverrunQuests} quests), repairs: ${refs}`)
      }
    }
  }
  lines.push("", `Repair references: ${detail(report.repairs)}`,
    `Unsupported repair indexes: ${detail(rankings.unsupportedRepairIndexes)}`,
    "", "Quest outcomes and deadlines (timestamps in ms)")
  for (const row of report.rows) lines.push(`  ${detail(row)}`)
  lines.push("", "Deadline overrun windows (ms)")
  for (const window of report.windows) {
    const { causes, ...totals } = window
    lines.push(`  ${detail(totals)}`)
    for (const cause of causes) lines.push(`    ${detail(cause)}`)
  }
  return lines.join("\n")
}

export async function runAudit(argv: string[]) {
  let path: string | undefined
  let json = false
  let selected = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--audit" && !selected) selected = true
    else if (arg === "--json" && !json) json = true
    else if (arg === "--file" && path === undefined && argv[i + 1] && !argv[i + 1]!.startsWith("-")) {
      path = argv[++i]
    } else {
      console.error("Usage: bun run eta --audit [--file PATH] [--json]")
      process.exitCode = 2
      return
    }
  }

  try {
    const report = await audit(path)
    console.log(json ? JSON.stringify(report, null, 2) : formatAudit(report))
  } catch {
    // Parser and filesystem errors can contain private text or absolute paths.
    console.error("ETA audit failed. Supply a readable, sanitized snapshot of real Ichor history.")
    process.exitCode = 1
  }
}
