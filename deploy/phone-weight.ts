/** First-page weight budget limits, fault checks, and CLI report formatting for `bun run phone`. */
import type { PhoneFault } from "./phone.ts"

export type BudgetSpec = {
  rawBytes: number
  gzipBytes: number
  maxIncreasePct: number
}

export type BudgetLimits = {
  rawBytes: number
  gzipBytes: number
}

export type PhoneBudgetSummary = {
  rawBytes: number
  gzipBytes: number
  baselineRaw: number
  baselineGzip: number
  limitRaw: number
  limitGzip: number
  maxIncreasePct: number
}

export type PhoneReportInput = {
  faults: readonly Pick<PhoneFault, "engine" | "page" | "context" | "kind" | "detail">[]
  sheetPath?: string
  sheetBytes?: number
  webkitRan: boolean
  webkitNote: string
  budget: {
    rawBytes: number
    gzipBytes: number
    baselineRaw: number
    baselineGzip: number
    maxIncreasePct: number
  }
  pagesChecked: number
  elapsedMs: number
}

export type PhoneCliReport = {
  stdout: string[]
  stderr: string[]
  exitCode: 0 | 1
}

export function budgetLimits(spec: BudgetSpec): BudgetLimits {
  const factor = 1 + spec.maxIncreasePct / 100
  return {
    rawBytes: Math.floor(spec.rawBytes * factor),
    gzipBytes: Math.floor(spec.gzipBytes * factor),
  }
}

export function budgetSummary(
  measured: { rawBytes: number; gzipBytes: number },
  spec: BudgetSpec,
): PhoneBudgetSummary {
  const limits = budgetLimits(spec)
  return {
    rawBytes: measured.rawBytes,
    gzipBytes: measured.gzipBytes,
    baselineRaw: spec.rawBytes,
    baselineGzip: spec.gzipBytes,
    limitRaw: limits.rawBytes,
    limitGzip: limits.gzipBytes,
    maxIncreasePct: spec.maxIncreasePct,
  }
}

export function checkBudget(
  measured: { rawBytes: number; gzipBytes: number },
  spec: BudgetSpec,
): PhoneFault[] {
  const faults: PhoneFault[] = []
  const factor = 1 + spec.maxIncreasePct / 100
  const limits = budgetLimits(spec)
  if (measured.gzipBytes > spec.gzipBytes * factor) {
    const pct = ((measured.gzipBytes / spec.gzipBytes - 1) * 100).toFixed(1)
    faults.push({
      engine: "budget",
      page: "/",
      context: "first-page weight",
      kind: "budget",
      detail: `first-page gzip weight ${measured.gzipBytes} B is +${pct}% over baseline ${spec.gzipBytes} B (limit ${limits.gzipBytes} B, +${spec.maxIncreasePct}%)`,
    })
  }
  if (measured.rawBytes > spec.rawBytes * factor) {
    const pct = ((measured.rawBytes / spec.rawBytes - 1) * 100).toFixed(1)
    faults.push({
      engine: "budget",
      page: "/",
      context: "first-page weight",
      kind: "budget",
      detail: `first-page raw weight ${measured.rawBytes} B is +${pct}% over baseline ${spec.rawBytes} B (limit ${limits.rawBytes} B, +${spec.maxIncreasePct}%)`,
    })
  }
  return faults
}

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`
}

export function formatPhoneReport(res: PhoneReportInput): PhoneCliReport {
  const limits = budgetLimits({
    rawBytes: res.budget.baselineRaw,
    gzipBytes: res.budget.baselineGzip,
    maxIncreasePct: res.budget.maxIncreasePct,
  })
  const stdout = [
    `Phone check (${(res.elapsedMs / 1000).toFixed(1)}s): ${res.pagesChecked} page audits across Chromium${res.webkitRan ? " + WebKit" : ""}, ` +
      `first-page weight ${formatKb(res.budget.gzipBytes)} gz / ${formatKb(res.budget.rawBytes)} raw ` +
      `(baseline ${formatKb(res.budget.baselineGzip)} gz / ${formatKb(res.budget.baselineRaw)} raw, limit +${res.budget.maxIncreasePct}%).`,
    `First-page weight (allowance +${res.budget.maxIncreasePct}%):`,
    `  gzip: ${res.budget.gzipBytes} B (${formatKb(res.budget.gzipBytes)}), baseline ${res.budget.baselineGzip} B (${formatKb(res.budget.baselineGzip)}), limit ${limits.gzipBytes} B (${formatKb(limits.gzipBytes)})`,
    `  raw: ${res.budget.rawBytes} B (${formatKb(res.budget.rawBytes)}), baseline ${res.budget.baselineRaw} B (${formatKb(res.budget.baselineRaw)}), limit ${limits.rawBytes} B (${formatKb(limits.rawBytes)})`,
    `WebKit: ${res.webkitNote}`,
  ]
  if (res.sheetPath && res.sheetBytes !== undefined) {
    stdout.push(`Phone sheet: ${res.sheetPath} (${(res.sheetBytes / 1048576).toFixed(2)} MB)`)
  }
  const stderr: string[] = []
  if (res.faults.length > 0) {
    stderr.push(`\nFound ${res.faults.length} phone fault(s):`)
    for (const f of res.faults) {
      stderr.push(`  [${f.engine}] ${f.page} (${f.context}) [${f.kind}]: ${f.detail}`)
    }
    return { stdout, stderr, exitCode: 1 }
  }
  stdout.push("All phone checks passed.")
  return { stdout, stderr, exitCode: 0 }
}
