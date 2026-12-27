/**
 * Read-only comparison tool for Delta connection stability measurements.
 *
 * Repeatable invocation:
 *   bun deploy/delta-stability.ts BEFORE.jsonl AFTER.jsonl
 *
 * Accepts two local anonymized JSONL files containing records with:
 *   - start: UTC ISO-8601 timestamp string
 *   - end: UTC ISO-8601 timestamp string
 *   - kind: "coverage" | "disconnect" | "heartbeat-gap" | "work"
 *   - cause?: string (optional; deployment causes are separated without hiding totals)
 *   - workId?: string (required for "work" records)
 *   - completions?: number (optional non-negative integer for "work" records; defaults to 1)
 *
 * Never collects credentials, payloads, or contacts any server.
 */
import { readFileSync } from "node:fs"

export type RecordKind = "coverage" | "disconnect" | "heartbeat-gap" | "work"
export type CauseBucket = "deployment" | "genuine"

export interface StabilityRecord {
  start: string
  end: string
  startMs: number
  endMs: number
  kind: RecordKind
  cause?: string
  workId?: string
  completions?: number
}

export interface Interval {
  start: number
  end: number
}

export interface OutageMetrics {
  outageCount: number
  disconnectsPerObservedHour: number | null
  downtimeMs: number
  medianOutageMs: number | null
  maxOutageMs: number | null
}

export interface StabilitySummary {
  label: string
  observedMs: number
  observedHours: number
  observedUptimeMs: number
  observedAvailabilityPct: number | null
  coverageSpanMs: number
  missingCoverageMs: number
  missingCoverageGaps: Interval[]
  outsideCoverageRecords: number
  outsideCoverageDurationMs: number
  total: OutageMetrics
  genuine: OutageMetrics
  deployment: OutageMetrics
  maxHeartbeatGapMs: number | null
  distinctCompletedWork: number
  totalCompletions: number
  duplicateCompletions: number
  duplicateWorkIds: string[]
  insufficientObservations: boolean
  hasMissingCoverage: boolean
  hasUnmatchedEvents: boolean
}

export interface ComparisonReport {
  before: StabilitySummary
  after: StabilitySummary
  comparable: boolean
  unmatchedWindows: boolean
  insufficientObservations: boolean
  windowRatio: number | null
  warnings: string[]
}

/** Minimum observed hours required to treat a window as sufficient for comparison. */
export const MIN_OBSERVED_HOURS = 1
/** Maximum observed-duration ratio between BEFORE and AFTER before labeling unmatched windows. */
export const MAX_WINDOW_RATIO = 2

const MS_PER_HOUR = 3_600_000
const VALID_KINDS = new Set<string>(["coverage", "disconnect", "heartbeat-gap", "work"])
const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|\+00:00)$/
const DEPLOYMENT_CAUSE_RE = /(?:^|[^a-z])(deploy|deployment|release|rollout)(?:$|[^a-z])/i

/** Strictly parses a UTC ISO-8601 timestamp string to epoch milliseconds, rejecting non-UTC or invalid calendar dates. */
export function parseUtcIso(value: unknown, field: string, line: number): number {
  if (typeof value !== "string") {
    throw new Error(`Line ${line}: ${field} must be a UTC ISO-8601 string`)
  }
  const match = UTC_ISO_RE.exec(value)
  if (!match) {
    throw new Error(`Line ${line}: malformed UTC ISO timestamp in ${field}: ${JSON.stringify(value)}`)
  }
  const [, yStr, moStr, dStr, hStr, miStr, sStr, fracStr] = match
  if (!yStr || !moStr || !dStr || !hStr || !miStr || !sStr) {
    throw new Error(`Line ${line}: malformed UTC ISO timestamp in ${field}: ${JSON.stringify(value)}`)
  }
  const year = Number(yStr)
  const month = Number(moStr)
  const day = Number(dStr)
  const hour = Number(hStr)
  const minute = Number(miStr)
  const second = Number(sStr)
  const millis = fracStr ? Number(fracStr.slice(0, 3).padEnd(3, "0")) : 0

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Line ${line}: out-of-range timestamp component in ${field}: ${JSON.stringify(value)}`)
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, millis)
  const check = new Date(ms)
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
  ) {
    throw new Error(`Line ${line}: invalid calendar date in ${field}: ${JSON.stringify(value)}`)
  }
  return ms
}

/** Classifies a disconnect cause into deployment vs genuine. Unknown or missing causes stay genuine. */
export function classifyCause(cause?: string): CauseBucket {
  if (cause && DEPLOYMENT_CAUSE_RE.test(cause.trim())) return "deployment"
  return "genuine"
}

/** Parses and validates anonymized JSONL text into typed records. */
export function parseJsonl(text: string): StabilityRecord[] {
  const records: StabilityRecord[] = []
  const lines = text.split(/\r?\n/)

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim() ?? ""
    if (!raw) continue
    const lineNo = i + 1

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`Line ${lineNo}: invalid JSON`)
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Line ${lineNo}: record must be a JSON object`)
    }
    const obj = parsed as Record<string, unknown>
    const kind = obj.kind
    if (typeof kind !== "string" || !VALID_KINDS.has(kind)) {
      throw new Error(`Line ${lineNo}: kind must be one of coverage, disconnect, heartbeat-gap, work`)
    }

    const startMs = parseUtcIso(obj.start, "start", lineNo)
    const endMs = parseUtcIso(obj.end, "end", lineNo)
    if (endMs < startMs) {
      throw new Error(`Line ${lineNo}: end (${String(obj.end)}) is before start (${String(obj.start)})`)
    }

    let cause: string | undefined
    if (obj.cause !== undefined) {
      if (typeof obj.cause !== "string") {
        throw new Error(`Line ${lineNo}: cause must be a string when provided`)
      }
      cause = obj.cause.trim()
    }

    let workId: string | undefined
    if (obj.workId !== undefined) {
      if (typeof obj.workId !== "string" || obj.workId.trim().length === 0) {
        throw new Error(`Line ${lineNo}: workId must be a non-empty string when provided`)
      }
      workId = obj.workId.trim()
    }
    if (kind === "work" && !workId) {
      throw new Error(`Line ${lineNo}: work record requires a non-empty workId`)
    }

    let completions: number | undefined
    if (obj.completions !== undefined) {
      if (typeof obj.completions !== "number" || !Number.isInteger(obj.completions) || obj.completions < 0) {
        throw new Error(`Line ${lineNo}: completions must be a non-negative integer when provided`)
      }
      completions = obj.completions
    }

    records.push({
      start: obj.start as string,
      end: obj.end as string,
      startMs,
      endMs,
      kind: kind as RecordKind,
      cause,
      workId,
      completions,
    })
  }

  return records
}

/** Merges overlapping or adjacent positive-length intervals into sorted disjoint intervals. */
export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const valid = intervals
    .filter(iv => iv.end > iv.start)
    .map(iv => ({ start: iv.start, end: iv.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end)

  const merged: Interval[] = []
  for (const iv of valid) {
    const prev = merged[merged.length - 1]
    if (prev && iv.start <= prev.end) {
      if (iv.end > prev.end) prev.end = iv.end
    } else {
      merged.push(iv)
    }
  }
  return merged
}

/** Clips an interval to sorted disjoint coverage intervals. */
export function clipToCoverage(iv: Interval, coverage: readonly Interval[]): Interval[] {
  if (iv.end <= iv.start) return []
  const clipped: Interval[] = []
  for (const cov of coverage) {
    if (cov.end <= iv.start) continue
    if (cov.start >= iv.end) break
    const start = Math.max(iv.start, cov.start)
    const end = Math.min(iv.end, cov.end)
    if (end > start) clipped.push({ start, end })
  }
  return clipped
}

function sumDuration(intervals: readonly Interval[]): number {
  let total = 0
  for (const iv of intervals) total += iv.end - iv.start
  return total
}

function medianSorted(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid] ?? null
  const a = sorted[mid - 1]
  const b = sorted[mid]
  return a !== undefined && b !== undefined ? (a + b) / 2 : null
}

function computeOutageMetrics(intervals: readonly Interval[], observedHours: number): OutageMetrics {
  const unioned = mergeIntervals(intervals)
  const durations = unioned.map(iv => iv.end - iv.start).sort((a, b) => a - b)
  const downtimeMs = sumDuration(unioned)
  const outageCount = unioned.length
  const maxOutageMs = durations.length > 0 ? (durations[durations.length - 1] ?? null) : null
  return {
    outageCount,
    disconnectsPerObservedHour: observedHours > 0 ? outageCount / observedHours : null,
    downtimeMs,
    medianOutageMs: medianSorted(durations),
    maxOutageMs,
  }
}

function overlapsCoverage(startMs: number, endMs: number, coverage: readonly Interval[]): boolean {
  if (startMs === endMs) {
    return coverage.some(c => c.start <= startMs && startMs <= c.end)
  }
  return clipToCoverage({ start: startMs, end: endMs }, coverage).length > 0
}

/** Computes normalized stability metrics for a single anonymized JSONL observation stream. */
export function summarizeRecords(records: readonly StabilityRecord[], label: string): StabilitySummary {
  const coverage = mergeIntervals(
    records.filter(r => r.kind === "coverage").map(r => ({ start: r.startMs, end: r.endMs })),
  )
  const observedMs = sumDuration(coverage)
  const observedHours = observedMs / MS_PER_HOUR

  const missingCoverageGaps: Interval[] = []
  for (let i = 1; i < coverage.length; i++) {
    const prev = coverage[i - 1]
    const curr = coverage[i]
    if (prev && curr && curr.start > prev.end) {
      missingCoverageGaps.push({ start: prev.end, end: curr.start })
    }
  }
  const firstCov = coverage[0]
  const lastCov = coverage[coverage.length - 1]
  const coverageSpanMs = firstCov && lastCov ? lastCov.end - firstCov.start : 0
  const missingCoverageMs = sumDuration(missingCoverageGaps)

  const clippedAllDisconnects: Interval[] = []
  const clippedGenuineDisconnects: Interval[] = []
  const clippedDeploymentDisconnects: Interval[] = []
  const clippedHeartbeatGaps: Interval[] = []
  const workCompletions = new Map<string, number>()

  let outsideCoverageRecords = 0
  let outsideCoverageDurationMs = 0

  for (const r of records) {
    if (r.kind === "coverage") continue

    if (r.kind === "disconnect") {
      const rawDuration = r.endMs - r.startMs
      const clipped = clipToCoverage({ start: r.startMs, end: r.endMs }, coverage)
      const clippedDuration = sumDuration(clipped)
      const dropped = rawDuration - clippedDuration
      if (dropped > 0 || (rawDuration === 0 && !overlapsCoverage(r.startMs, r.endMs, coverage))) {
        outsideCoverageRecords++
        outsideCoverageDurationMs += dropped
      }
      clippedAllDisconnects.push(...clipped)
      if (classifyCause(r.cause) === "deployment") {
        clippedDeploymentDisconnects.push(...clipped)
      } else {
        clippedGenuineDisconnects.push(...clipped)
      }
      continue
    }

    if (r.kind === "heartbeat-gap") {
      const rawDuration = r.endMs - r.startMs
      const clipped = clipToCoverage({ start: r.startMs, end: r.endMs }, coverage)
      const clippedDuration = sumDuration(clipped)
      const dropped = rawDuration - clippedDuration
      if (dropped > 0 || (rawDuration === 0 && !overlapsCoverage(r.startMs, r.endMs, coverage))) {
        outsideCoverageRecords++
        outsideCoverageDurationMs += dropped
      }
      clippedHeartbeatGaps.push(...clipped)
      continue
    }

    if (r.kind === "work") {
      if (!overlapsCoverage(r.startMs, r.endMs, coverage)) {
        outsideCoverageRecords++
        outsideCoverageDurationMs += r.endMs - r.startMs
        continue
      }
      const count = r.completions ?? 1
      if (count > 0 && r.workId) {
        workCompletions.set(r.workId, (workCompletions.get(r.workId) ?? 0) + count)
      }
    }
  }

  const total = computeOutageMetrics(clippedAllDisconnects, observedHours)
  const genuine = computeOutageMetrics(clippedGenuineDisconnects, observedHours)
  const deployment = computeOutageMetrics(clippedDeploymentDisconnects, observedHours)

  const unionedHeartbeats = mergeIntervals(clippedHeartbeatGaps)
  let maxHeartbeatGapMs: number | null = null
  for (const iv of unionedHeartbeats) {
    const dur = iv.end - iv.start
    if (maxHeartbeatGapMs === null || dur > maxHeartbeatGapMs) maxHeartbeatGapMs = dur
  }

  let distinctCompletedWork = 0
  let totalCompletions = 0
  const duplicateWorkIds: string[] = []
  for (const [workId, count] of workCompletions.entries()) {
    if (count >= 1) {
      distinctCompletedWork++
      totalCompletions += count
      if (count > 1) duplicateWorkIds.push(workId)
    }
  }
  duplicateWorkIds.sort()
  const duplicateCompletions = totalCompletions - distinctCompletedWork

  const observedUptimeMs = Math.max(0, observedMs - total.downtimeMs)
  const observedAvailabilityPct = observedMs > 0 ? (observedUptimeMs / observedMs) * 100 : null
  const insufficientObservations = observedHours < MIN_OBSERVED_HOURS
  const hasMissingCoverage = missingCoverageMs > 0 || observedMs === 0
  const hasUnmatchedEvents = outsideCoverageRecords > 0

  return {
    label,
    observedMs,
    observedHours,
    observedUptimeMs,
    observedAvailabilityPct,
    coverageSpanMs,
    missingCoverageMs,
    missingCoverageGaps,
    outsideCoverageRecords,
    outsideCoverageDurationMs,
    total,
    genuine,
    deployment,
    maxHeartbeatGapMs,
    distinctCompletedWork,
    totalCompletions,
    duplicateCompletions,
    duplicateWorkIds,
    insufficientObservations,
    hasMissingCoverage,
    hasUnmatchedEvents,
  }
}

/** Compares BEFORE and AFTER stability summaries, surfacing unmatched windows and insufficient observations. */
export function compareSummaries(before: StabilitySummary, after: StabilitySummary): ComparisonReport {
  const warnings: string[] = []
  const insufficientObservations = before.insufficientObservations || after.insufficientObservations

  if (before.observedMs === 0) {
    warnings.push(`insufficient observations: BEFORE has 0.00h observed coverage (unobserved time is not uptime)`)
  } else if (before.insufficientObservations) {
    warnings.push(`insufficient observations: BEFORE has ${before.observedHours.toFixed(2)}h observed (< ${MIN_OBSERVED_HOURS}h minimum)`)
  }

  if (after.observedMs === 0) {
    warnings.push(`insufficient observations: AFTER has 0.00h observed coverage (unobserved time is not uptime)`)
  } else if (after.insufficientObservations) {
    warnings.push(`insufficient observations: AFTER has ${after.observedHours.toFixed(2)}h observed (< ${MIN_OBSERVED_HOURS}h minimum)`)
  }

  let windowRatio: number | null = null
  let unmatchedWindows = false

  if (before.observedMs === 0 || after.observedMs === 0) {
    unmatchedWindows = true
    warnings.push("unmatched windows: one or both inputs have zero observed coverage")
  } else {
    const hi = Math.max(before.observedMs, after.observedMs)
    const lo = Math.min(before.observedMs, after.observedMs)
    windowRatio = hi / lo
    if (windowRatio > MAX_WINDOW_RATIO) {
      unmatchedWindows = true
      warnings.push(
        `unmatched windows: observed duration ratio is ${windowRatio.toFixed(2)}x (${before.observedHours.toFixed(2)}h vs ${after.observedHours.toFixed(2)}h; max ${MAX_WINDOW_RATIO}x)`,
      )
    }
  }

  if (before.missingCoverageMs > 0) {
    warnings.push(
      `missing coverage in BEFORE: ${formatDuration(before.missingCoverageMs)} across ${before.missingCoverageGaps.length} gap(s) (excluded from uptime)`,
    )
  }
  if (after.missingCoverageMs > 0) {
    warnings.push(
      `missing coverage in AFTER: ${formatDuration(after.missingCoverageMs)} across ${after.missingCoverageGaps.length} gap(s) (excluded from uptime)`,
    )
  }
  if (before.hasUnmatchedEvents) {
    unmatchedWindows = true
    warnings.push(
      `unmatched windows in BEFORE: ${before.outsideCoverageRecords} record(s) fell outside coverage (${formatDuration(before.outsideCoverageDurationMs)} excluded)`,
    )
  }
  if (after.hasUnmatchedEvents) {
    unmatchedWindows = true
    warnings.push(
      `unmatched windows in AFTER: ${after.outsideCoverageRecords} record(s) fell outside coverage (${formatDuration(after.outsideCoverageDurationMs)} excluded)`,
    )
  }

  const comparable = !insufficientObservations && !unmatchedWindows
  return {
    before,
    after,
    comparable,
    unmatchedWindows,
    insufficientObservations,
    windowRatio,
    warnings,
  }
}

/** Formats milliseconds into a deterministic human-readable duration. */
export function formatDuration(ms: number | null): string {
  if (ms === null) return "n/a"
  if (ms === 0) return "0s"
  if (ms < 1000) return `${Math.round(ms)}ms`
  const totalSeconds = ms / 1000
  if (totalSeconds < 60) {
    return Number.isInteger(totalSeconds) ? `${totalSeconds}s` : `${totalSeconds.toFixed(1)}s`
  }
  const wholeSeconds = Math.round(totalSeconds)
  const hours = Math.floor(wholeSeconds / 3600)
  const minutes = Math.floor((wholeSeconds % 3600) / 60)
  const seconds = wholeSeconds % 60
  const parts: string[] = []
  if (hours > 0) parts.push(`${hours}h`)
  if (minutes > 0) parts.push(`${minutes}m`)
  if (seconds > 0) parts.push(`${seconds}s`)
  return parts.join(" ")
}

function formatRate(rate: number | null): string {
  return rate === null ? "n/a" : `${rate.toFixed(2)}/h`
}

function formatOutageLine(name: string, m: OutageMetrics): string {
  return `  ${name}: ${m.outageCount} (${formatRate(m.disconnectsPerObservedHour)}), downtime ${formatDuration(m.downtimeMs)}, median ${formatDuration(m.medianOutageMs)}, max ${formatDuration(m.maxOutageMs)}`
}

function formatSection(title: string, s: StabilitySummary): string[] {
  const labels: string[] = []
  if (s.insufficientObservations) labels.push("insufficient observations")
  if (s.missingCoverageMs > 0 || s.observedMs === 0) labels.push("missing coverage")
  if (s.hasUnmatchedEvents) labels.push("unmatched windows")

  const uptimeText = s.observedAvailabilityPct === null
    ? "n/a (no coverage; unobserved is not uptime)"
    : `${formatDuration(s.observedUptimeMs)} (${s.observedAvailabilityPct.toFixed(2)}% of observed)`

  const dupSuffix = s.duplicateWorkIds.length > 0 ? ` [${s.duplicateWorkIds.join(", ")}]` : ""
  const missingText = s.observedMs === 0
    ? "no coverage records (entire window unobserved)"
    : `${formatDuration(s.missingCoverageMs)} (${s.missingCoverageGaps.length} gap(s))`

  return [
    `${title} (${s.label})`,
    `  Status: ${labels.length > 0 ? labels.join(", ") : "ok"}`,
    `  Observed hours: ${s.observedHours.toFixed(2)}h (${formatDuration(s.observedMs)})`,
    `  Observed uptime: ${uptimeText}`,
    `  Missing coverage: ${missingText}`,
    `  Outside-coverage records: ${s.outsideCoverageRecords} (${formatDuration(s.outsideCoverageDurationMs)} excluded)`,
    `  Disconnects per observed hour (total): ${formatRate(s.total.disconnectsPerObservedHour)} (${s.total.outageCount} outage(s))`,
    `  Total downtime: ${formatDuration(s.total.downtimeMs)}`,
    `  Median outage: ${formatDuration(s.total.medianOutageMs)}`,
    `  Maximum outage: ${formatDuration(s.total.maxOutageMs)}`,
    formatOutageLine("Genuine outages", s.genuine),
    formatOutageLine("Deployment outages", s.deployment),
    `  Maximum heartbeat gap: ${formatDuration(s.maxHeartbeatGapMs)}`,
    `  Distinct completed work: ${s.distinctCompletedWork}`,
    `  Duplicate completions: ${s.duplicateCompletions}${dupSuffix}`,
  ]
}

function formatDeltaNumber(before: number | null, after: number | null, suffix: string): string {
  if (before === null || after === null) return "n/a"
  const diff = after - before
  const sign = diff > 0 ? "+" : ""
  return `${before.toFixed(2)}${suffix} -> ${after.toFixed(2)}${suffix} (${sign}${diff.toFixed(2)}${suffix})`
}

/** Formats a full comparison report as deterministic plain text. */
export function formatComparison(report: ComparisonReport): string {
  const statusFlags: string[] = []
  if (report.comparable) {
    statusFlags.push("comparable")
  } else {
    if (report.insufficientObservations) statusFlags.push("insufficient observations")
    if (report.unmatchedWindows) statusFlags.push("unmatched windows")
  }

  const lines: string[] = [
    "Delta Connection Stability Comparison",
    `Comparison status: ${statusFlags.join(", ")}`,
  ]

  if (report.warnings.length > 0) {
    lines.push("Warnings:")
    for (const w of report.warnings) lines.push(`  - ${w}`)
  }

  lines.push("")
  lines.push(...formatSection("BEFORE", report.before))
  lines.push("")
  lines.push(...formatSection("AFTER", report.after))
  lines.push("")
  lines.push("DELTA (BEFORE -> AFTER)")
  lines.push(
    `  Disconnects/h (total): ${formatDeltaNumber(report.before.total.disconnectsPerObservedHour, report.after.total.disconnectsPerObservedHour, "/h")}`,
  )
  lines.push(
    `  Disconnects/h (genuine): ${formatDeltaNumber(report.before.genuine.disconnectsPerObservedHour, report.after.genuine.disconnectsPerObservedHour, "/h")}`,
  )
  lines.push(
    `  Total downtime: ${formatDuration(report.before.total.downtimeMs)} -> ${formatDuration(report.after.total.downtimeMs)}`,
  )
  lines.push(
    `  Genuine downtime: ${formatDuration(report.before.genuine.downtimeMs)} -> ${formatDuration(report.after.genuine.downtimeMs)}`,
  )
  lines.push(
    `  Deployment downtime: ${formatDuration(report.before.deployment.downtimeMs)} -> ${formatDuration(report.after.deployment.downtimeMs)}`,
  )
  lines.push(
    `  Maximum outage: ${formatDuration(report.before.total.maxOutageMs)} -> ${formatDuration(report.after.total.maxOutageMs)}`,
  )
  lines.push(
    `  Maximum heartbeat gap: ${formatDuration(report.before.maxHeartbeatGapMs)} -> ${formatDuration(report.after.maxHeartbeatGapMs)}`,
  )
  lines.push(
    `  Distinct completed work: ${report.before.distinctCompletedWork} -> ${report.after.distinctCompletedWork}`,
  )
  lines.push(
    `  Duplicate completions: ${report.before.duplicateCompletions} -> ${report.after.duplicateCompletions}`,
  )

  return lines.join("\n")
}

/** Reads and compares two local JSONL files. */
export function compareFiles(beforePath: string, afterPath: string): ComparisonReport {
  const beforeText = readFileSync(beforePath, "utf8")
  const afterText = readFileSync(afterPath, "utf8")
  const before = summarizeRecords(parseJsonl(beforeText), beforePath)
  const after = summarizeRecords(parseJsonl(afterText), afterPath)
  return compareSummaries(before, after)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log("Usage: bun deploy/delta-stability.ts BEFORE.jsonl AFTER.jsonl")
    process.exit(0)
  }
  const beforePath = args[0]
  const afterPath = args[1]
  if (args.length !== 2 || !beforePath || !afterPath) {
    console.error("Usage: bun deploy/delta-stability.ts BEFORE.jsonl AFTER.jsonl")
    process.exit(1)
  }
  try {
    const report = compareFiles(beforePath, afterPath)
    console.log(formatComparison(report))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
