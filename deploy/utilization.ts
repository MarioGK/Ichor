#!/usr/bin/env bun
import { readFileSync } from "node:fs"
import {
  measureIdleSlots,
  summarizeBenchmarkUtilization,
  type BenchmarkReportLike,
  type FleetSlotSnapshot,
  type IdleSlotReport,
  type UtilizationSummary,
} from "../src/utilization.ts"

export const HELP = `utilization — Offline Flash/Helium utilization and idle eligible slot report

Usage:
  bun deploy/utilization.ts --benchmark <path> [--json]
  bun deploy/utilization.ts --fleet <path> [--json]
  bun deploy/utilization.ts --help

Options:
  --benchmark <path>   Summarize a sanitized model-benchmark JSON report by role and workspace.
  --fleet <path>       Measure idle eligible slots for scouts, planning, building, and review.
  --json               Emit structured JSON instead of plain text.
  --help, -h           Show this help and exit 0.`

const fmtShare = (v: number | null) => v === null ? "n/a" : `${(v * 100).toFixed(1)}%`
const fmtMs = (ms: number | null) => ms === null ? "n/a" : ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}m` : `${(ms / 1000).toFixed(1)}s`

export function formatBenchmarkUtilization(s: UtilizationSummary): string {
  const lines = [
    `Model Utilization Summary (${s.totalAttempts} attempts)`,
    `Overall: Flash ${s.flashAttempts}/${s.totalAttempts} (${fmtShare(s.flashShare)}) · Helium ${s.heliumAttempts}/${s.totalAttempts} (${fmtShare(s.heliumShare)}) · Light ${s.lightAttempts}/${s.totalAttempts} (${fmtShare(s.lightShare)}) · Strong ${s.strongAttempts}/${s.totalAttempts} (${fmtShare(s.strongShare)})`,
    "",
    "By role:",
    ...s.byRole.map(r =>
      `  ${r.role.padEnd(10)} total=${String(r.totalAttempts).padStart(4)}  flash=${String(r.flashAttempts).padStart(3)} (${fmtShare(r.flashShare).padStart(5)})  helium=${String(r.heliumAttempts).padStart(3)} (${fmtShare(r.heliumShare).padStart(5)})  strong=${String(r.strongAttempts).padStart(4)} (${fmtShare(r.strongShare).padStart(5)})`,
    ),
  ]
  if (s.byWorkspaceRole.length) {
    lines.push("", "By workspace + role:")
    for (const r of s.byWorkspaceRole) {
      lines.push(`  W${r.workspace ?? "?"} ${r.role.padEnd(10)} total=${String(r.totalAttempts).padStart(4)}  flash=${String(r.flashAttempts).padStart(3)} (${fmtShare(r.flashShare).padStart(5)})  helium=${String(r.heliumAttempts).padStart(3)} (${fmtShare(r.heliumShare).padStart(5)})  strong=${String(r.strongAttempts).padStart(4)} (${fmtShare(r.strongShare).padStart(5)})`)
    }
  }
  if (s.models.length) {
    lines.push("", "By model:")
    for (const m of s.models) {
      const done = m.completionPct === null ? "n/a" : `${m.completionPct.toFixed(1)}%`
      lines.push(`  [${m.bucket.padEnd(6)}] ${(m.model ?? "(none)").padEnd(54)} n=${String(m.attempts).padStart(4)} done=${done.padStart(6)} p50=${fmtMs(m.p50Ms).padStart(6)} p95=${fmtMs(m.p95Ms).padStart(6)} retries=${m.retries}`)
    }
  }
  if (s.limits.length) {
    lines.push("", "Limits:")
    for (const l of s.limits) lines.push(`  - ${l}`)
  }
  return lines.join("\n")
}

export function formatIdleSlots(r: IdleSlotReport): string {
  const lines = [
    `Fleet Idle Eligible Slots (${r.ownedWorkers} owned worker(s), busy ${r.totalBusyWorkerSlots}, free ${r.totalFreeWorkerSlots}, util ${fmtShare(r.workerUtilization)})`,
    `  scouts:   ${r.stages.scouts.totalLightIdleSlots} idle light (${r.stages.scouts.flashIdleSlots} Flash, ${r.stages.scouts.heliumOnlyIdleSlots} Helium-only, ${r.stages.scouts.sharedLightIdleSlots} shared Flash+Helium)`,
    `  planning: ${r.stages.planning.strongIdleSlots} idle strong-Leader`,
    `  building: ${r.stages.building.flashIdleSlots} Flash, ${r.stages.building.heliumOnlyIdleSlots} Helium-only, ${r.stages.building.strongIdleSlots} strong`,
    `  review:   ${r.stages.review.leadFlashIdleSlots} lead Flash, ${r.stages.review.seraphSpareFlashSlots} Seraph spare Flash`,
  ]
  if (r.idleGaps.length) {
    lines.push("Idle gaps:")
    for (const g of r.idleGaps) lines.push(`  - [${g.stage}] ${g.note}`)
  } else {
    lines.push("Idle gaps: none")
  }
  return lines.join("\n")
}

export function runCli(argv: readonly string[]): { code: number; stdout: string; stderr: string } {
  let benchmarkPath: string | undefined
  let fleetPath: string | undefined
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--help" || arg === "-h") return { code: 0, stdout: `${HELP}\n`, stderr: "" }
    if (arg === "--json") { json = true; continue }
    if (arg === "--benchmark") { benchmarkPath = argv[++i]; continue }
    if (arg.startsWith("--benchmark=")) { benchmarkPath = arg.slice("--benchmark=".length); continue }
    if (arg === "--fleet") { fleetPath = argv[++i]; continue }
    if (arg.startsWith("--fleet=")) { fleetPath = arg.slice("--fleet=".length); continue }
    return { code: 2, stdout: "", stderr: `Unknown argument: ${arg}\n` }
  }
  if (!benchmarkPath && !fleetPath) {
    return { code: 2, stdout: "", stderr: "Pass --benchmark <path> or --fleet <path>. Run with --help for usage.\n" }
  }
  try {
    if (benchmarkPath) {
      const parsed = JSON.parse(readFileSync(benchmarkPath, "utf8")) as BenchmarkReportLike
      const summary = summarizeBenchmarkUtilization(parsed)
      return { code: 0, stdout: (json ? JSON.stringify(summary, null, 2) : formatBenchmarkUtilization(summary)) + "\n", stderr: "" }
    }
    const parsed = JSON.parse(readFileSync(fleetPath!, "utf8")) as FleetSlotSnapshot
    const report = measureIdleSlots(parsed)
    return { code: 0, stdout: (json ? JSON.stringify(report, null, 2) : formatIdleSlots(report)) + "\n", stderr: "" }
  } catch (e) {
    return { code: 1, stdout: "", stderr: `${e instanceof Error ? e.message : String(e)}\n` }
  }
}

if (import.meta.main) {
  const res = runCli(process.argv.slice(2))
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  process.exit(res.code)
}
