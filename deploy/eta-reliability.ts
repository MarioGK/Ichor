import { createHash } from "node:crypto"
import type { Happened, Quest } from "../src/types.ts"
import { accuracy } from "./eta-accuracy.ts"
import { readEvidence, type Evidence, type Finish, type PromiseEvidence } from "./eta-evidence.ts"
import { intervals, type Cause } from "./eta-intervals.ts"
import { auditRows, type AuditRow } from "./eta-outcomes.ts"
import { pairedReplay, type PairedReport } from "./eta-paired.ts"
import { rankDelays } from "./eta-rank.ts"
import { readReal, type RealInput } from "./eta-real.ts"

export type EtaBoundary = RealInput["boundaries"][number]
export type { RealInput }

const MINUTE_MS = 60_000
const WILSON_Z_95 = 1.959963984540054
const FINISH_KINDS = ["live", "repository", "report"] as const
type VerifiedFinishKind = (typeof FINISH_KINDS)[number]

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export const SUFFICIENCY_RULE = {
  name: "conservative-real-matched-strata-v1",
  minComparableBaselinePerBound: 20,
  minComparableCorrectedPerBound: 20,
  maxOpenOverdueRatePct: 10,
  confidenceLevelPct: 95,
  requireSameFinishSeparate: true,
  requireNonOverlappingWilsonBounds: true,
  description:
    "Live improvement requires captured real observations (never historical replay, proxies, simulations, or elapsed cause totals) with at least 20 verified comparable completions in both baseline and corrected cohorts on common frozen strata within the same finish kind, an open overdue rate <= 10% in the corrected cohort, and a 95% Wilson lower bound for corrected coverage strictly above the 95% Wilson upper bound for baseline coverage without regressing the other bound. Otherwise live improvement is explicitly unproven.",
} as const

export const ELIGIBILITY_RULES = {
  assignment:
    "Assign by original observed issuance timestamp and validated estimator version against durable half-open activation intervals [fromAt, toAt). Completion time never assigns treatment. Missing/unknown versions, version-boundary mismatches, boundary gaps and ambiguous boundaries remain visible and unscored.",
  eligibility:
    "Verified completion with an observed original first estimate issued at or before cutoff, valid start trigger at or before cutoff, non-negative non-inverted bounds, and verified finish receipt matching promise target (live->live, done->repository, report->report).",
  timing:
    "Start is issuance time when condition is none, else verified trigger time. Finish is verified receipt time. Error is endAt - dueAt in ms (positive means late, <= 0 is a hit, < 0 is overestimation).",
  strata:
    "Frozen from fields evidenced at or before issuance only: target, condition, bound availability, and evidenced workload class (lane, lifecycle stage, and open dependency wait at issuance). Never reads post-issuance events, plans, files, or outcomes.",
  separation:
    "Historical audit, historical chronological replay, and subsequent real deliveries are reported separately. Finish kinds (live, repository, report) are never mixed. Pinned historical snapshot IDs/timestamps are never joined or compared against live identities.",
} as const

export type ActivationInterval = {
  version: string
  ref: string
  fromAt: number
  fromIso: string
  toAt: number | null
  toIso: string | null
  ambiguous: boolean
}

export type BoundAvailability = "both" | "mid-only" | "high-only" | "none"

export type FrozenStratum = {
  key: string
  target: PromiseEvidence["target"]
  condition: PromiseEvidence["condition"]
  boundAvailability: BoundAvailability
  workloadClass: string
}

export type AssignmentStatus =
  | "assigned"
  | "unobserved-estimate"
  | "boundary-gap"
  | "ambiguous-boundary"
  | "missing-version"
  | "unknown-version"
  | "version-mismatch"

export type RealRow = {
  id: string
  project: string
  questAt: number
  issuedAt: number | null
  startAt: number | null
  endAt: number
  midDueAt: number | null
  highDueAt: number | null
  midErrorMs: number | null
  highErrorMs: number | null
  evidence: AuditRow["evidence"]
  finish: Finish["kind"]
  outcome: AuditRow["outcome"]
  unfinished: boolean
  midOverdue: boolean
  highOverdue: boolean
  recordedVersion: string | null
  boundaryVersion: string | null
  boundaryRef: string | null
  assignedVersion: string | null
  assignmentStatus: AssignmentStatus
  crossedRelease: boolean
  stratum: FrozenStratum | null
  gaps: string[]
}

export type UncertaintyInterval = {
  method: "wilson-95"
  lowPct: number | null
  highPct: number | null
  widthPct: number | null
}

export type BoundSummary = {
  eligible: number
  hits: number
  ratePct: number | null
  uncertainty: UncertaintyInterval
  medianSignedMs: number | null
  medianAbsoluteMs: number | null
  overestimated: number
  overestimationPct: number | null
  medianOverestimationMs: number | null
  maxOverestimationMs: number | null
  worst: { id: string; overrunMs: number }[]
  ids: string[]
}

export type FinishBoundSummary = {
  finish: VerifiedFinishKind
  sampleSize: number
  mid: BoundSummary
  high: BoundSummary
}

export type RealCohortSummary = {
  version: string
  refs: string[]
  totalAssigned: number
  completed: number
  pending: number
  unfinished: number
  midOverdue: number
  highOverdue: number
  crossedRelease: number
  exclusions: Record<string, number>
  byFinish: Record<VerifiedFinishKind, FinishBoundSummary>
  mid: BoundSummary
  high: BoundSummary
}

export type ComparableDelta = {
  hitsDelta: number | null
  ratePctDelta: number | null
  medianSignedMsDelta: number | null
  medianAbsoluteMsDelta: number | null
  overestimationPctDelta: number | null
  medianOverestimationMsDelta: number | null
  maxOverestimationMsDelta: number | null
  worstOverrunMsDelta: number | null
}

export type ComparableBoundComparison = {
  baseline: BoundSummary
  corrected: BoundSummary
  delta: ComparableDelta
}

export type StratumComparison = {
  stratum: FrozenStratum
  finish: VerifiedFinishKind
  baselineCompleted: number
  correctedCompleted: number
  mid: ComparableBoundComparison
  high: ComparableBoundComparison
}

export type FinishComparison = {
  finish: VerifiedFinishKind
  commonStrata: string[]
  baselineCompleted: number
  correctedCompleted: number
  mid: ComparableBoundComparison
  high: ComparableBoundComparison
  strata: StratumComparison[]
}

export type UnmatchedStratumSummary = {
  stratum: FrozenStratum
  finish: VerifiedFinishKind
  presentIn: "baseline-only" | "corrected-only"
  sampleSize: number
  mid: BoundSummary
  high: BoundSummary
}

export type CauseRankingEntry = {
  cause: Cause
  elapsedMs: number
  prePromiseMs: number
  promiseMs: number
  unscoredMs: number
  midOverrunMs: number
  highOverrunMs: number
  quests: number
  midOverrunQuests: number
  highOverrunQuests: number
}

export type CauseRankingBucket = {
  quests: number
  byElapsed: CauseRankingEntry[]
  byFrequency: CauseRankingEntry[]
}

export type HistoricalAuditSection = {
  source: string
  sourceDigest: string
  cutoff: number
  cutoffIso: string
  gaps: string[]
  coverage: ReturnType<typeof accuracy>["coverage"]
  groups: ReturnType<typeof accuracy>["groups"]
  rankings: ReturnType<typeof rankDelays>["rankings"]
  repairs: Evidence["repairs"]
  unsupportedRepairIndexes: number[]
}

export type RealSection = {
  captureStatus: "captured" | "not-captured-historical-only"
  captureNote: string
  source: string | null
  sourceDigest: string | null
  cutoff: number
  cutoffIso: string
  gaps: string[]
  boundaries: ActivationInterval[]
  boundaryIssues: string[]
  baselineVersion: string | null
  correctedVersion: string | null
  sampleSizes: {
    rawQuests: number
    futureExcludedQuests: number
    duplicateQuestsRemoved: number
    uniqueQuests: number
    observedFirstEstimates: number
    assignedQuests: number
    unscoredQuests: number
    qualifyingSubsequentObservations: number
    byVersion: Record<string, number>
    byAssignmentStatus: Record<AssignmentStatus, number>
    byOutcome: Record<AuditRow["outcome"], number>
  }
  exclusions: Record<string, number>
  openOverdue: {
    pending: number
    unfinished: number
    midOverdue: number
    highOverdue: number
    byVersion: Record<string, { pending: number; unfinished: number; midOverdue: number; highOverdue: number }>
  }
  cohorts: Record<string, RealCohortSummary>
  comparable: {
    baselineVersion: string | null
    correctedVersion: string | null
    commonStrataCount: number
    byFinish: Record<VerifiedFinishKind, FinishComparison>
  }
  unmatchedStrata: UnmatchedStratumSummary[]
  remainingCauses: {
    interpretation: string
    all: CauseRankingBucket
    baseline: CauseRankingBucket
    corrected: CauseRankingBucket
    unfinished: CauseRankingBucket
    unscored: CauseRankingBucket
  }
  rows: RealRow[]
}

export type ReliabilityVerdict = {
  liveImprovement: "unproven" | "improved" | "regressed" | "inconclusive"
  sufficient: boolean
  sufficiencyRule: typeof SUFFICIENCY_RULE
  reasons: string[]
  followUp: {
    blockingRelease: false
    required: boolean
    command: string
    jsonCommand: string
    note: string
    remainingNeeded: {
      baseline: number
      corrected: number
    }
  }
}

export type ReliabilityReport = {
  mode: "full" | "historical-only"
  cutoff: number
  cutoffIso: string
  sourceDigest: string
  eligibilityRules: typeof ELIGIBILITY_RULES
  historicalAudit: HistoricalAuditSection
  historicalReplay: PairedReport
  real: RealSection
  verdict: ReliabilityVerdict
}

export type ReliabilityOptions = {
  historical?: Evidence
  cutoff?: number
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex")
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => compare(a, b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function bump(map: Record<string, number>, key: string, by = 1) {
  map[key] = (map[key] ?? 0) + by
}

function wilson95(hits: number, eligible: number): UncertaintyInterval {
  if (eligible <= 0) {
    return { method: "wilson-95", lowPct: null, highPct: null, widthPct: null }
  }
  const p = hits / eligible
  const z2 = WILSON_Z_95 * WILSON_Z_95
  const denom = 1 + z2 / eligible
  const center = (p + z2 / (2 * eligible)) / denom
  const margin = (WILSON_Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * eligible)) / eligible)) / denom
  const lowPct = Math.max(0, 100 * (center - margin))
  const highPct = Math.min(100, 100 * (center + margin))
  return {
    method: "wilson-95",
    lowPct,
    highPct,
    widthPct: highPct - lowPct,
  }
}

function computeBoundSummary(rows: readonly RealRow[], bound: "mid" | "high"): BoundSummary {
  const ids: string[] = []
  const errors: number[] = []
  const overestimations: number[] = []
  const worst: { id: string; overrunMs: number }[] = []

  for (const row of rows) {
    if (row.outcome !== "completed") continue
    const err = bound === "mid" ? row.midErrorMs : row.highErrorMs
    if (err === null || !Number.isFinite(err)) continue
    ids.push(row.id)
    errors.push(err)
    if (err > 0) worst.push({ id: row.id, overrunMs: err })
    else if (err < 0) overestimations.push(-err)
  }

  const eligible = errors.length
  const hits = eligible - worst.length
  const overestimated = overestimations.length
  worst.sort((a, b) => b.overrunMs - a.overrunMs || compare(a.id, b.id))

  return {
    eligible,
    hits,
    ratePct: eligible > 0 ? (100 * hits) / eligible : null,
    uncertainty: wilson95(hits, eligible),
    medianSignedMs: median(errors),
    medianAbsoluteMs: median(errors.map(Math.abs)),
    overestimated,
    overestimationPct: eligible > 0 ? (100 * overestimated) / eligible : null,
    medianOverestimationMs: eligible === 0 ? null : overestimated === 0 ? 0 : median(overestimations),
    maxOverestimationMs: eligible === 0 ? null : overestimated === 0 ? 0 : Math.max(...overestimations),
    worst,
    ids,
  }
}

function compareBoundSummaries(baseline: BoundSummary, corrected: BoundSummary): ComparableBoundComparison {
  const both = baseline.eligible > 0 && corrected.eligible > 0
  const sub = (a: number | null, b: number | null) => (!both || a === null || b === null ? null : a - b)
  const baseWorst = baseline.eligible > 0 ? (baseline.worst[0]?.overrunMs ?? 0) : null
  const corrWorst = corrected.eligible > 0 ? (corrected.worst[0]?.overrunMs ?? 0) : null
  return {
    baseline,
    corrected,
    delta: {
      hitsDelta: both ? corrected.hits - baseline.hits : null,
      ratePctDelta: sub(corrected.ratePct, baseline.ratePct),
      medianSignedMsDelta: sub(corrected.medianSignedMs, baseline.medianSignedMs),
      medianAbsoluteMsDelta: sub(corrected.medianAbsoluteMs, baseline.medianAbsoluteMs),
      overestimationPctDelta: sub(corrected.overestimationPct, baseline.overestimationPct),
      medianOverestimationMsDelta: sub(corrected.medianOverestimationMs, baseline.medianOverestimationMs),
      maxOverestimationMsDelta: sub(corrected.maxOverestimationMs, baseline.maxOverestimationMs),
      worstOverrunMsDelta: sub(corrWorst, baseWorst),
    },
  }
}

function buildBoundaries(rawBoundaries: readonly EtaBoundary[], cutoff: number): {
  intervals: ActivationInterval[]
  knownVersions: Set<string>
  issues: string[]
} {
  const issues: string[] = []
  const valid: EtaBoundary[] = []
  const seenExact = new Set<string>()

  for (let i = 0; i < rawBoundaries.length; i++) {
    const b = rawBoundaries[i]!
    const version = typeof b?.version === "string" ? b.version.trim() : ""
    const ref = typeof b?.ref === "string" ? b.ref.trim() : ""
    const at = b?.at
    if (!version || !ref || !Number.isSafeInteger(at) || at <= 0) {
      issues.push(`Invalid boundary at index ${i}`)
      continue
    }
    if (at > cutoff) continue
    const sig = `${at}\0${version}\0${ref}`
    if (seenExact.has(sig)) continue
    seenExact.add(sig)
    valid.push({ version, at, ref })
  }

  valid.sort((a, b) => a.at - b.at || compare(a.version, b.version) || compare(a.ref, b.ref))

  const byAt = new Map<number, EtaBoundary[]>()
  for (const b of valid) {
    const list = byAt.get(b.at) ?? []
    list.push(b)
    byAt.set(b.at, list)
  }

  const timestamps = [...byAt.keys()].sort((a, b) => a - b)
  const knownVersions = new Set<string>()
  const result: ActivationInterval[] = []

  for (let i = 0; i < timestamps.length; i++) {
    const at = timestamps[i]!
    const group = byAt.get(at)!
    const nextAt = timestamps[i + 1] ?? null
    const ambiguous = group.length > 1
    if (ambiguous) {
      issues.push(`Conflicting boundaries at ${at} (${new Date(at).toISOString()}): ${group.map(g => `${g.version}@${g.ref}`).join(", ")}`)
    }
    for (const g of group) knownVersions.add(g.version)
    const primary = group[0]!
    result.push({
      version: ambiguous ? "ambiguous" : primary.version,
      ref: ambiguous ? group.map(g => g.ref).join("|") : primary.ref,
      fromAt: at,
      fromIso: new Date(at).toISOString(),
      toAt: nextAt,
      toIso: nextAt !== null ? new Date(nextAt).toISOString() : null,
      ambiguous,
    })
  }

  return { intervals: result, knownVersions, issues }
}

function findActiveInterval(
  activationIntervals: readonly ActivationInterval[],
  issuedAt: number,
): ActivationInterval | undefined {
  for (const interval of activationIntervals) {
    if (issuedAt >= interval.fromAt && (interval.toAt === null || issuedAt < interval.toAt)) {
      return interval
    }
  }
  return undefined
}

function pickComparisonVersions(
  activationIntervals: readonly ActivationInterval[],
): { baselineVersion: string | null; correctedVersion: string | null } {
  const orderedDistinct: string[] = []
  for (const interval of activationIntervals) {
    if (interval.ambiguous) continue
    if (!orderedDistinct.includes(interval.version)) orderedDistinct.push(interval.version)
  }
  const hasBaseline = orderedDistinct.includes("baseline")
  const hasCorrected = orderedDistinct.includes("corrected")

  if (hasBaseline || hasCorrected) {
    return {
      baselineVersion: hasBaseline ? "baseline" : orderedDistinct.find(v => v !== "corrected") ?? null,
      correctedVersion: hasCorrected ? "corrected" : orderedDistinct.at(-1) ?? null,
    }
  }
  if (orderedDistinct.length >= 2) {
    return {
      baselineVersion: orderedDistinct[orderedDistinct.length - 2]!,
      correctedVersion: orderedDistinct[orderedDistinct.length - 1]!,
    }
  }
  if (orderedDistinct.length === 1) {
    return { baselineVersion: null, correctedVersion: orderedDistinct[0]! }
  }
  return { baselineVersion: null, correctedVersion: null }
}

function freezeStratum(q: Quest, first: PromiseEvidence): FrozenStratum {
  const issuedAt = first.at
  const boundAvailability: BoundAvailability =
    first.midMin !== undefined && first.highMin !== undefined
      ? "both"
      : first.midMin !== undefined
        ? "mid-only"
        : first.highMin !== undefined
          ? "high-only"
          : "none"

  // Only inspect events evidenced at or before issuance. Never read post-issuance
  // events, final plans, final file lists, final rounds, or later outcomes.
  const priorEvents: Happened[] = (q.events ?? [])
    .filter(e => Number.isFinite(e.at) && e.at <= issuedAt)
    .sort((a, b) => a.at - b.at)

  const promotedAt = q.events?.find(e => e.what === "large")?.at ?? q.large?.at
  let lane: "report" | "promoted" | "small" | "standard"
  if (first.target === "report") {
    lane = "report"
  } else if (promotedAt !== undefined && promotedAt <= issuedAt) {
    lane = "promoted"
  } else if (q.small === true || (promotedAt !== undefined && promotedAt > issuedAt)) {
    // If promotion happened strictly after issuance, the quest was still in the small lane at issuance.
    lane = "small"
  } else {
    lane = "standard"
  }

  let stage: "pre-plan" | "planned" | "review" = "pre-plan"
  let waitingDependency = false
  for (const e of priorEvents) {
    if (e.what === "planned" || e.what === "go" || e.what === "begun" || e.what === "check" || e.what === "done" || e.what === "back") {
      if (stage === "pre-plan") stage = "planned"
    } else if (e.what === "judge" || e.what === "passed" || e.what === "pushing") {
      stage = "review"
    }
    if (e.what === "waits") {
      waitingDependency = e.cause === "quest"
    } else if (e.what === "on" || e.what === "posted" || e.what === "delivered" || e.what === "stopped") {
      waitingDependency = false
    }
  }

  const workloadClass = `${lane}:${stage}:${waitingDependency ? "blocked" : "unblocked"}`
  const key = `${first.target}|${first.condition}|${boundAvailability}|${workloadClass}`
  return {
    key,
    target: first.target,
    condition: first.condition,
    boundAvailability,
    workloadClass,
  }
}

function deduplicateRealQuests(quests: readonly Quest[], cutoff: number): {
  quests: Quest[]
  futureExcluded: number
  duplicatesRemoved: number
} {
  let futureExcluded = 0
  let duplicatesRemoved = 0
  const unique = new Map<string, Quest>()

  const progressScore = (q: Quest) => {
    const endedByCutoff = q.ended !== undefined && q.ended <= cutoff ? q.ended : -1
    const eventCount = (q.events ?? []).filter(e => Number.isFinite(e.at) && e.at <= cutoff).length
    return { endedByCutoff, eventCount }
  }

  for (const q of quests) {
    if (!Number.isSafeInteger(q.at) || q.at > cutoff) {
      futureExcluded++
      continue
    }
    const prev = unique.get(q.id)
    if (!prev) {
      unique.set(q.id, q)
      continue
    }
    duplicatesRemoved++
    const a = progressScore(prev)
    const b = progressScore(q)
    if (b.endedByCutoff > a.endedByCutoff || (b.endedByCutoff === a.endedByCutoff && b.eventCount > a.eventCount)) {
      unique.set(q.id, q)
    }
  }

  const ordered = [...unique.values()].sort((a, b) => a.at - b.at || compare(a.id, b.id))
  return { quests: ordered, futureExcluded, duplicatesRemoved }
}

function resolveRealRow(
  q: Quest,
  evidence: Evidence,
  versions: Record<string, string>,
  activationIntervals: readonly ActivationInterval[],
  knownVersions: ReadonlySet<string>,
  cutoff: number,
): RealRow {
  const fact = evidence.facts[q.id]
  const rawFirst = fact?.first && fact.first.at <= cutoff ? fact.first : undefined
  const observedFirst = rawFirst?.kind === "observed" ? rawFirst : undefined

  const finishRecord = fact?.finish && fact.finish.at <= cutoff ? fact.finish : undefined
  const verifiedFinish = finishRecord && finishRecord.kind !== "unknown" ? finishRecord : undefined

  const terminal = q.ended === undefined || q.ended <= cutoff
  const stopped = terminal && q.state === "stopped"
  const delivered = terminal && q.state === "delivered"
  const unfinished = !stopped && !delivered && !verifiedFinish
  const terminalAt = stopped || delivered ? q.ended : undefined
  const endAt = stopped ? terminalAt ?? cutoff : verifiedFinish?.at ?? terminalAt ?? cutoff

  const gaps = new Set(fact?.gaps ?? [])
  if (!observedFirst) gaps.add("missing observed first estimate")
  if (delivered && !verifiedFinish) gaps.add("unverified delivery")
  if ((stopped || delivered) && q.ended === undefined && !verifiedFinish) gaps.add("missing terminal time")

  const rawRecorded = versions[q.id]
  const recordedVersion = typeof rawRecorded === "string" && rawRecorded.trim() ? rawRecorded.trim() : null

  let boundaryVersion: string | null = null
  let boundaryRef: string | null = null
  let assignedVersion: string | null = null
  let assignmentStatus: AssignmentStatus = "unobserved-estimate"
  let crossedRelease = false
  let stratum: FrozenStratum | null = null

  if (observedFirst) {
    stratum = freezeStratum(q, observedFirst)
    const active = findActiveInterval(activationIntervals, observedFirst.at)
    if (!active) {
      assignmentStatus = "boundary-gap"
      gaps.add("issuance outside durable activation intervals")
    } else if (active.ambiguous) {
      assignmentStatus = "ambiguous-boundary"
      boundaryVersion = active.version
      boundaryRef = active.ref
      gaps.add("ambiguous release boundary at issuance")
    } else {
      boundaryVersion = active.version
      boundaryRef = active.ref
      if (active.toAt !== null && endAt >= active.toAt) {
        crossedRelease = true
      }
      if (!recordedVersion) {
        assignmentStatus = "missing-version"
        gaps.add("missing recorded estimator version")
      } else if (!knownVersions.has(recordedVersion)) {
        assignmentStatus = "unknown-version"
        gaps.add("unknown recorded estimator version")
      } else if (recordedVersion !== active.version) {
        assignmentStatus = "version-mismatch"
        gaps.add("recorded estimator version disagrees with active release boundary")
      } else {
        assignmentStatus = "assigned"
        assignedVersion = active.version
      }
    }
  }

  const base: RealRow = {
    id: q.id,
    project: q.project,
    questAt: q.at,
    issuedAt: observedFirst?.at ?? null,
    startAt: null,
    endAt,
    midDueAt: null,
    highDueAt: null,
    midErrorMs: null,
    highErrorMs: null,
    evidence: observedFirst ? "observed" : rawFirst?.kind ?? "missing",
    finish: verifiedFinish?.kind ?? "unknown",
    outcome: "missing",
    unfinished,
    midOverdue: false,
    highOverdue: false,
    recordedVersion,
    boundaryVersion,
    boundaryRef,
    assignedVersion,
    assignmentStatus,
    crossedRelease,
    stratum,
    gaps: [],
  }

  const finishRow = (outcome: AuditRow["outcome"], gap?: string): RealRow => {
    if (gap) gaps.add(gap)
    return { ...base, outcome, gaps: [...gaps] }
  }

  if (!Number.isSafeInteger(endAt) || endAt < q.at || !Number.isSafeInteger(q.at)) {
    return finishRow("invalid", "invalid quest chronology")
  }
  if (!observedFirst) {
    return finishRow(stopped ? "stopped" : "missing")
  }

  const { at, midMin, highMin, condition, triggerAt, target } = observedFirst
  if (!Number.isSafeInteger(at) || at < q.at || at > endAt) {
    return finishRow("invalid", "estimate outside quest window")
  }
  if (midMin === undefined) gaps.add("missing midpoint")
  if (highMin === undefined) gaps.add("missing upper bound")
  if (target === "unknown") gaps.add("unknown promise target")

  const start = condition === "none" ? at : triggerAt
  if (start === undefined || start > cutoff) {
    return finishRow(stopped ? "stopped" : "pending", "condition not evidenced by cutoff")
  }
  if (!Number.isSafeInteger(start) || start < at || start > endAt) {
    return finishRow("invalid", "trigger outside promise window")
  }

  for (const minutes of [midMin, highMin]) {
    if (minutes !== undefined && (minutes < 0 || !Number.isSafeInteger(start + minutes * MINUTE_MS))) {
      return finishRow("invalid", "invalid estimate duration")
    }
  }
  if (midMin !== undefined && highMin !== undefined && midMin > highMin) {
    return finishRow("invalid", "inverted estimate bounds")
  }

  base.startAt = start
  if (midMin !== undefined) base.midDueAt = start + midMin * MINUTE_MS
  if (highMin !== undefined) base.highDueAt = start + highMin * MINUTE_MS
  base.midOverdue = unfinished && base.midDueAt !== null && cutoff > base.midDueAt
  base.highOverdue = unfinished && base.highDueAt !== null && cutoff > base.highDueAt

  if (stopped) return finishRow("stopped")
  if (midMin === undefined && highMin === undefined) return finishRow("missing")
  if (unfinished) return finishRow("unfinished")
  if (!verifiedFinish || target === "unknown") return finishRow("unverified")
  if (verifiedFinish.kind !== (target === "done" ? "repository" : target)) {
    return finishRow("mismatch", "finish differs from promise target")
  }

  if (base.midDueAt !== null) base.midErrorMs = endAt - base.midDueAt
  if (base.highDueAt !== null) base.highErrorMs = endAt - base.highDueAt
  return finishRow("completed")
}

function emptyTimes() {
  return { elapsedMs: 0, prePromiseMs: 0, promiseMs: 0, unscoredMs: 0, midOverrunMs: 0, highOverrunMs: 0 }
}

function rankRealCauses(
  rows: readonly RealRow[],
  questById: ReadonlyMap<string, Quest>,
  cutoff: number,
): CauseRankingBucket {
  const totals = new Map<Cause, CauseRankingEntry>()

  for (const row of rows) {
    const q = questById.get(row.id)
    const from = row.issuedAt ?? row.questAt
    const to = row.endAt
    const boundedEvents = (q?.events ?? []).filter(e => Number.isFinite(e.at) && e.at <= cutoff)
    const started = row.evidence === "observed" && row.outcome !== "invalid" && row.outcome !== "pending"
      && row.startAt !== null && from <= row.startAt && row.startAt <= to

    const perQuest = new Map<Cause, ReturnType<typeof emptyTimes>>()
    for (const span of intervals(boundedEvents, from, to)) {
      const part = emptyTimes()
      part.elapsedMs = span.to - span.from
      if (started && row.startAt !== null) {
        const start = Math.max(span.from, row.startAt)
        part.promiseMs = Math.max(0, span.to - start)
        part.prePromiseMs = part.elapsedMs - part.promiseMs
        const beyond = (due: number | null) =>
          due !== null && Number.isFinite(due) && due >= row.startAt!
            ? Math.max(0, span.to - Math.max(start, due))
            : 0
        part.midOverrunMs = beyond(row.midDueAt)
        part.highOverrunMs = beyond(row.highDueAt)
      } else {
        part.unscoredMs = part.elapsedMs
      }
      const existing = perQuest.get(span.cause) ?? emptyTimes()
      existing.elapsedMs += part.elapsedMs
      existing.prePromiseMs += part.prePromiseMs
      existing.promiseMs += part.promiseMs
      existing.unscoredMs += part.unscoredMs
      existing.midOverrunMs += part.midOverrunMs
      existing.highOverrunMs += part.highOverrunMs
      perQuest.set(span.cause, existing)
    }

    for (const [cause, times] of perQuest) {
      const entry = totals.get(cause) ?? {
        cause,
        ...emptyTimes(),
        quests: 0,
        midOverrunQuests: 0,
        highOverrunQuests: 0,
      }
      entry.elapsedMs += times.elapsedMs
      entry.prePromiseMs += times.prePromiseMs
      entry.promiseMs += times.promiseMs
      entry.unscoredMs += times.unscoredMs
      entry.midOverrunMs += times.midOverrunMs
      entry.highOverrunMs += times.highOverrunMs
      entry.quests++
      if (times.midOverrunMs > 0) entry.midOverrunQuests++
      if (times.highOverrunMs > 0) entry.highOverrunQuests++
      totals.set(cause, entry)
    }
  }

  const entries = [...totals.values()]
  return {
    quests: rows.length,
    byElapsed: [...entries].sort((a, b) => b.elapsedMs - a.elapsedMs || compare(a.cause, b.cause)),
    byFrequency: [...entries].sort((a, b) => b.quests - a.quests || compare(a.cause, b.cause)),
  }
}

function buildCohortSummary(
  version: string,
  refs: string[],
  rows: readonly RealRow[],
): RealCohortSummary {
  const exclusions: Record<string, number> = {}
  let completed = 0
  let pending = 0
  let unfinished = 0
  let midOverdue = 0
  let highOverdue = 0
  let crossedRelease = 0

  for (const row of rows) {
    if (row.crossedRelease) crossedRelease++
    if (row.outcome === "completed") completed++
    else bump(exclusions, row.outcome)
    if (row.outcome === "pending") pending++
    if (row.unfinished) {
      unfinished++
      if (row.midOverdue) midOverdue++
      if (row.highOverdue) highOverdue++
    }
  }

  const byFinish = {} as Record<VerifiedFinishKind, FinishBoundSummary>
  for (const kind of FINISH_KINDS) {
    const subset = rows.filter(r => r.outcome === "completed" && r.finish === kind)
    byFinish[kind] = {
      finish: kind,
      sampleSize: subset.length,
      mid: computeBoundSummary(subset, "mid"),
      high: computeBoundSummary(subset, "high"),
    }
  }

  return {
    version,
    refs,
    totalAssigned: rows.length,
    completed,
    pending,
    unfinished,
    midOverdue,
    highOverdue,
    crossedRelease,
    exclusions,
    byFinish,
    mid: computeBoundSummary(rows, "mid"),
    high: computeBoundSummary(rows, "high"),
  }
}

function buildHistoricalSections(historical: Evidence): {
  historicalAudit: HistoricalAuditSection
  historicalReplay: PairedReport
} {
  const rows = auditRows(historical)
  const { coverage, groups } = accuracy(rows)
  const { rankings } = rankDelays(historical.quests, rows, historical.repairs)
  const historicalReplay = pairedReplay(historical)
  const historicalAudit: HistoricalAuditSection = {
    source: historical.source,
    sourceDigest: sha256({
      source: historical.source,
      cutoff: historical.cutoff,
      quests: historical.quests,
      tasks: historical.tasks,
      facts: historical.facts,
      repairs: historical.repairs,
    }),
    cutoff: historical.cutoff,
    cutoffIso: new Date(historical.cutoff).toISOString(),
    gaps: historical.gaps,
    coverage,
    groups,
    rankings,
    repairs: historical.repairs,
    unsupportedRepairIndexes: rankings.unsupportedRepairIndexes,
  }
  return { historicalAudit, historicalReplay }
}

function buildEmptyRealSection(cutoff: number, captureNote: string): RealSection {
  const emptyBound = computeBoundSummary([], "mid")
  const emptyFinishComparison = (finish: VerifiedFinishKind): FinishComparison => ({
    finish,
    commonStrata: [],
    baselineCompleted: 0,
    correctedCompleted: 0,
    mid: compareBoundSummaries(emptyBound, emptyBound),
    high: compareBoundSummaries(emptyBound, emptyBound),
    strata: [],
  })
  const emptyBucket: CauseRankingBucket = { quests: 0, byElapsed: [], byFrequency: [] }
  return {
    captureStatus: "not-captured-historical-only",
    captureNote,
    source: null,
    sourceDigest: null,
    cutoff,
    cutoffIso: new Date(cutoff).toISOString(),
    gaps: ["Real evidence was not captured (--historical-only offline mode)."],
    boundaries: [],
    boundaryIssues: [],
    baselineVersion: null,
    correctedVersion: null,
    sampleSizes: {
      rawQuests: 0,
      futureExcludedQuests: 0,
      duplicateQuestsRemoved: 0,
      uniqueQuests: 0,
      observedFirstEstimates: 0,
      assignedQuests: 0,
      unscoredQuests: 0,
      qualifyingSubsequentObservations: 0,
      byVersion: {},
      byAssignmentStatus: {
        assigned: 0,
        "unobserved-estimate": 0,
        "boundary-gap": 0,
        "ambiguous-boundary": 0,
        "missing-version": 0,
        "unknown-version": 0,
        "version-mismatch": 0,
      },
      byOutcome: {
        completed: 0,
        unfinished: 0,
        stopped: 0,
        pending: 0,
        unverified: 0,
        mismatch: 0,
        invalid: 0,
        missing: 0,
      },
    },
    exclusions: {},
    openOverdue: { pending: 0, unfinished: 0, midOverdue: 0, highOverdue: 0, byVersion: {} },
    cohorts: {},
    comparable: {
      baselineVersion: null,
      correctedVersion: null,
      commonStrataCount: 0,
      byFinish: {
        live: emptyFinishComparison("live"),
        repository: emptyFinishComparison("repository"),
        report: emptyFinishComparison("report"),
      },
    },
    unmatchedStrata: [],
    remainingCauses: {
      interpretation:
        "Disjoint elapsed intervals attributed to activity. Elapsed cause totals do not prove avoidable delay or live improvement.",
      all: emptyBucket,
      baseline: emptyBucket,
      corrected: emptyBucket,
      unfinished: emptyBucket,
      unscored: emptyBucket,
    },
    rows: [],
  }
}

function evaluateVerdict(real: RealSection): ReliabilityVerdict {
  const reasons: string[] = []
  let maxComparableBaseline = 0
  let maxComparableCorrected = 0

  for (const finish of FINISH_KINDS) {
    const fc = real.comparable.byFinish[finish]
    for (const bound of [fc.mid, fc.high]) {
      if (bound.baseline.eligible > maxComparableBaseline) maxComparableBaseline = bound.baseline.eligible
      if (bound.corrected.eligible > maxComparableCorrected) maxComparableCorrected = bound.corrected.eligible
    }
  }

  const remainingNeeded = {
    baseline: Math.max(0, SUFFICIENCY_RULE.minComparableBaselinePerBound - maxComparableBaseline),
    corrected: Math.max(0, SUFFICIENCY_RULE.minComparableCorrectedPerBound - maxComparableCorrected),
  }

  const makeFollowUp = (required: boolean) => ({
    blockingRelease: false as const,
    required,
    command: "bun deploy/eta-reliability.ts",
    jsonCommand: "bun deploy/eta-reliability.ts --json",
    note: "Retain as nonblocking follow-up and rerun as new verified real deliveries accumulate.",
    remainingNeeded,
  })

  if (real.captureStatus !== "captured") {
    reasons.push("Real evidence was not captured (--historical-only); historical audit and replay cannot prove live improvement.")
    return {
      liveImprovement: "unproven",
      sufficient: false,
      sufficiencyRule: SUFFICIENCY_RULE,
      reasons,
      followUp: makeFollowUp(true),
    }
  }

  if (!real.comparable.baselineVersion || !real.comparable.correctedVersion) {
    reasons.push("Both baseline and corrected durable release boundaries are required for a live before-and-after comparison.")
    return {
      liveImprovement: "unproven",
      sufficient: false,
      sufficiencyRule: SUFFICIENCY_RULE,
      reasons,
      followUp: makeFollowUp(true),
    }
  }

  const corrCohort = real.cohorts[real.comparable.correctedVersion]
  const corrTotalForOverdue = (corrCohort?.completed ?? 0) + (corrCohort?.unfinished ?? 0)
  const corrOverdueCount = Math.max(corrCohort?.midOverdue ?? 0, corrCohort?.highOverdue ?? 0)
  const corrOverdueRatePct = corrTotalForOverdue > 0 ? (100 * corrOverdueCount) / corrTotalForOverdue : 0
  if (corrTotalForOverdue > 0 && corrOverdueRatePct > SUFFICIENCY_RULE.maxOpenOverdueRatePct) {
    reasons.push(
      `Open overdue rate in ${real.comparable.correctedVersion} cohort is ${corrOverdueRatePct.toFixed(1)}%, exceeding the ${SUFFICIENCY_RULE.maxOpenOverdueRatePct}% censoring ceiling.`,
    )
  }

  const sufficientFinishes: FinishComparison[] = []
  for (const finish of FINISH_KINDS) {
    const fc = real.comparable.byFinish[finish]
    const midOk =
      fc.mid.baseline.eligible >= SUFFICIENCY_RULE.minComparableBaselinePerBound
      && fc.mid.corrected.eligible >= SUFFICIENCY_RULE.minComparableCorrectedPerBound
    const highOk =
      fc.high.baseline.eligible >= SUFFICIENCY_RULE.minComparableBaselinePerBound
      && fc.high.corrected.eligible >= SUFFICIENCY_RULE.minComparableCorrectedPerBound
    if (midOk || highOk) sufficientFinishes.push(fc)
  }

  if (!sufficientFinishes.length) {
    if (remainingNeeded.baseline > 0) {
      reasons.push(
        `Insufficient comparable real baseline completions on common strata (max ${maxComparableBaseline}, need >= ${SUFFICIENCY_RULE.minComparableBaselinePerBound}).`,
      )
    }
    if (remainingNeeded.corrected > 0) {
      reasons.push(
        `Insufficient comparable real corrected completions on common strata (max ${maxComparableCorrected}, need >= ${SUFFICIENCY_RULE.minComparableCorrectedPerBound}).`,
      )
    }
    if (!reasons.length) {
      reasons.push("No finish kind has enough comparable baseline and corrected real observations on common strata.")
    }
    return {
      liveImprovement: "unproven",
      sufficient: false,
      sufficiencyRule: SUFFICIENCY_RULE,
      reasons,
      followUp: makeFollowUp(true),
    }
  }

  if (reasons.length > 0) {
    return {
      liveImprovement: "unproven",
      sufficient: false,
      sufficiencyRule: SUFFICIENCY_RULE,
      reasons,
      followUp: makeFollowUp(true),
    }
  }

  let anyImproved = false
  let anyRegressed = false
  for (const fc of sufficientFinishes) {
    for (const [label, comp] of [["midpoint", fc.mid], ["upper bound", fc.high]] as const) {
      if (
        comp.baseline.eligible < SUFFICIENCY_RULE.minComparableBaselinePerBound
        || comp.corrected.eligible < SUFFICIENCY_RULE.minComparableCorrectedPerBound
      ) continue
      const bLow = comp.baseline.uncertainty.lowPct
      const bHigh = comp.baseline.uncertainty.highPct
      const cLow = comp.corrected.uncertainty.lowPct
      const cHigh = comp.corrected.uncertainty.highPct
      if (bLow !== null && bHigh !== null && cLow !== null && cHigh !== null) {
        if (cLow > bHigh) {
          anyImproved = true
          reasons.push(`${fc.finish} ${label} 95% Wilson lower bound (${cLow.toFixed(1)}%) exceeds baseline upper bound (${bHigh.toFixed(1)}%).`)
        } else if (cHigh < bLow) {
          anyRegressed = true
          reasons.push(`${fc.finish} ${label} 95% Wilson upper bound (${cHigh.toFixed(1)}%) falls below baseline lower bound (${bLow.toFixed(1)}%).`)
        }
      }
    }
  }

  if (anyRegressed) {
    return {
      liveImprovement: "regressed",
      sufficient: true,
      sufficiencyRule: SUFFICIENCY_RULE,
      reasons,
      followUp: makeFollowUp(false),
    }
  }
  if (anyImproved) {
    return {
      liveImprovement: "improved",
      sufficient: true,
      sufficiencyRule: SUFFICIENCY_RULE,
      reasons,
      followUp: makeFollowUp(false),
    }
  }

  reasons.push("Sample size threshold met, but 95% Wilson confidence intervals overlap; live improvement remains inconclusive.")
  return {
    liveImprovement: "inconclusive",
    sufficient: true,
    sufficiencyRule: SUFFICIENCY_RULE,
    reasons,
    followUp: makeFollowUp(true),
  }
}

export function reliability(input: RealInput, options: ReliabilityOptions = {}): ReliabilityReport {
  const historical = options.historical ?? readEvidence()
  const { historicalAudit, historicalReplay } = buildHistoricalSections(historical)
  const cutoff = options.cutoff ?? input.evidence.cutoff

  const { intervals: activationIntervals, knownVersions, issues: boundaryIssues } = buildBoundaries(
    input.boundaries,
    cutoff,
  )
  const { baselineVersion, correctedVersion } = pickComparisonVersions(activationIntervals)

  const { quests: dedupedQuests, futureExcluded, duplicatesRemoved } = deduplicateRealQuests(
    input.evidence.quests,
    cutoff,
  )
  const questById = new Map(dedupedQuests.map(q => [q.id, q]))

  const rows = dedupedQuests.map(q =>
    resolveRealRow(q, input.evidence, input.versions, activationIntervals, knownVersions, cutoff),
  )

  const byAssignmentStatus: Record<AssignmentStatus, number> = {
    assigned: 0,
    "unobserved-estimate": 0,
    "boundary-gap": 0,
    "ambiguous-boundary": 0,
    "missing-version": 0,
    "unknown-version": 0,
    "version-mismatch": 0,
  }
  const byOutcome: Record<AuditRow["outcome"], number> = {
    completed: 0,
    unfinished: 0,
    stopped: 0,
    pending: 0,
    unverified: 0,
    mismatch: 0,
    invalid: 0,
    missing: 0,
  }
  const byVersion: Record<string, number> = {}
  const exclusions: Record<string, number> = {}
  if (futureExcluded > 0) exclusions["future-after-cutoff"] = futureExcluded
  if (duplicatesRemoved > 0) exclusions["duplicate-quest-id"] = duplicatesRemoved

  let observedFirstEstimates = 0
  let assignedQuests = 0
  let unscoredQuests = 0
  let qualifyingSubsequentObservations = 0

  for (const row of rows) {
    byAssignmentStatus[row.assignmentStatus]++
    byOutcome[row.outcome]++
    if (row.evidence === "observed") observedFirstEstimates++
    if (row.assignmentStatus === "assigned" && row.assignedVersion !== null) {
      assignedQuests++
      bump(byVersion, row.assignedVersion)
      if (row.assignedVersion === correctedVersion && row.outcome === "completed") {
        qualifyingSubsequentObservations++
      }
      if (row.outcome !== "completed") bump(exclusions, `assigned:${row.outcome}`)
    } else {
      unscoredQuests++
      bump(exclusions, `unscored:${row.assignmentStatus}`)
    }
  }

  const refsByVersion = new Map<string, string[]>()
  for (const interval of activationIntervals) {
    if (interval.ambiguous) continue
    const list = refsByVersion.get(interval.version) ?? []
    if (!list.includes(interval.ref)) list.push(interval.ref)
    refsByVersion.set(interval.version, list)
  }

  const versionNames = [...new Set([...refsByVersion.keys(), ...Object.keys(byVersion)])].sort(compare)
  const cohorts: Record<string, RealCohortSummary> = {}
  const openOverdueByVersion: RealSection["openOverdue"]["byVersion"] = {}
  for (const version of versionNames) {
    const versionRows = rows.filter(r => r.assignmentStatus === "assigned" && r.assignedVersion === version)
    const summary = buildCohortSummary(version, refsByVersion.get(version) ?? [], versionRows)
    cohorts[version] = summary
    openOverdueByVersion[version] = {
      pending: summary.pending,
      unfinished: summary.unfinished,
      midOverdue: summary.midOverdue,
      highOverdue: summary.highOverdue,
    }
  }

  const openOverdue = {
    pending: rows.filter(r => r.outcome === "pending").length,
    unfinished: rows.filter(r => r.unfinished).length,
    midOverdue: rows.filter(r => r.midOverdue).length,
    highOverdue: rows.filter(r => r.highOverdue).length,
    byVersion: openOverdueByVersion,
  }

  // Comparable common-strata analysis (baseline vs corrected, keeping finish kinds separate).
  const byFinish = {} as Record<VerifiedFinishKind, FinishComparison>
  const unmatchedStrata: UnmatchedStratumSummary[] = []
  let commonStrataCount = 0

  for (const finish of FINISH_KINDS) {
    const baseFinishRows = baselineVersion
      ? rows.filter(r => r.assignmentStatus === "assigned" && r.assignedVersion === baselineVersion && r.outcome === "completed" && r.finish === finish && r.stratum !== null)
      : []
    const corrFinishRows = correctedVersion
      ? rows.filter(r => r.assignmentStatus === "assigned" && r.assignedVersion === correctedVersion && r.outcome === "completed" && r.finish === finish && r.stratum !== null)
      : []

    const baseByStratum = new Map<string, { stratum: FrozenStratum; rows: RealRow[] }>()
    for (const r of baseFinishRows) {
      const key = r.stratum!.key
      const entry = baseByStratum.get(key) ?? { stratum: r.stratum!, rows: [] }
      entry.rows.push(r)
      baseByStratum.set(key, entry)
    }

    const corrByStratum = new Map<string, { stratum: FrozenStratum; rows: RealRow[] }>()
    for (const r of corrFinishRows) {
      const key = r.stratum!.key
      const entry = corrByStratum.get(key) ?? { stratum: r.stratum!, rows: [] }
      entry.rows.push(r)
      corrByStratum.set(key, entry)
    }

    const allKeys = [...new Set([...baseByStratum.keys(), ...corrByStratum.keys()])].sort(compare)
    const commonKeys: string[] = []
    const matchedBaseRows: RealRow[] = []
    const matchedCorrRows: RealRow[] = []
    const strataComparisons: StratumComparison[] = []

    for (const key of allKeys) {
      const b = baseByStratum.get(key)
      const c = corrByStratum.get(key)
      if (b && c) {
        commonKeys.push(key)
        matchedBaseRows.push(...b.rows)
        matchedCorrRows.push(...c.rows)
        strataComparisons.push({
          stratum: b.stratum,
          finish,
          baselineCompleted: b.rows.length,
          correctedCompleted: c.rows.length,
          mid: compareBoundSummaries(computeBoundSummary(b.rows, "mid"), computeBoundSummary(c.rows, "mid")),
          high: compareBoundSummaries(computeBoundSummary(b.rows, "high"), computeBoundSummary(c.rows, "high")),
        })
      } else if (b) {
        unmatchedStrata.push({
          stratum: b.stratum,
          finish,
          presentIn: "baseline-only",
          sampleSize: b.rows.length,
          mid: computeBoundSummary(b.rows, "mid"),
          high: computeBoundSummary(b.rows, "high"),
        })
      } else if (c) {
        unmatchedStrata.push({
          stratum: c.stratum,
          finish,
          presentIn: "corrected-only",
          sampleSize: c.rows.length,
          mid: computeBoundSummary(c.rows, "mid"),
          high: computeBoundSummary(c.rows, "high"),
        })
      }
    }

    commonStrataCount += commonKeys.length
    byFinish[finish] = {
      finish,
      commonStrata: commonKeys,
      baselineCompleted: matchedBaseRows.length,
      correctedCompleted: matchedCorrRows.length,
      mid: compareBoundSummaries(computeBoundSummary(matchedBaseRows, "mid"), computeBoundSummary(matchedCorrRows, "mid")),
      high: compareBoundSummaries(computeBoundSummary(matchedBaseRows, "high"), computeBoundSummary(matchedCorrRows, "high")),
      strata: strataComparisons,
    }
  }

  const baselineRows = baselineVersion
    ? rows.filter(r => r.assignmentStatus === "assigned" && r.assignedVersion === baselineVersion)
    : []
  const correctedRows = correctedVersion
    ? rows.filter(r => r.assignmentStatus === "assigned" && r.assignedVersion === correctedVersion)
    : []
  const unfinishedRows = rows.filter(r => r.unfinished)
  const unscoredRows = rows.filter(r => r.assignmentStatus !== "assigned")

  const realDigest = sha256({
    source: input.evidence.source,
    cutoff,
    boundaries: activationIntervals,
    rows: rows.map(r => ({
      id: r.id,
      issuedAt: r.issuedAt,
      startAt: r.startAt,
      endAt: r.endAt,
      midDueAt: r.midDueAt,
      highDueAt: r.highDueAt,
      finish: r.finish,
      outcome: r.outcome,
      assignedVersion: r.assignedVersion,
      assignmentStatus: r.assignmentStatus,
      stratum: r.stratum?.key ?? null,
    })),
  })

  const real: RealSection = {
    captureStatus: "captured",
    captureNote:
      rows.length === 0
        ? "Real evidence captured at cutoff with zero qualifying quests."
        : `Real evidence captured at cutoff (${rows.length} unique quests, ${assignedQuests} assigned, ${unscoredQuests} unscored).`,
    source: input.evidence.source,
    sourceDigest: realDigest,
    cutoff,
    cutoffIso: new Date(cutoff).toISOString(),
    gaps: [...input.evidence.gaps],
    boundaries: activationIntervals,
    boundaryIssues,
    baselineVersion,
    correctedVersion,
    sampleSizes: {
      rawQuests: input.evidence.quests.length,
      futureExcludedQuests: futureExcluded,
      duplicateQuestsRemoved: duplicatesRemoved,
      uniqueQuests: rows.length,
      observedFirstEstimates,
      assignedQuests,
      unscoredQuests,
      qualifyingSubsequentObservations,
      byVersion,
      byAssignmentStatus,
      byOutcome,
    },
    exclusions,
    openOverdue,
    cohorts,
    comparable: {
      baselineVersion,
      correctedVersion,
      commonStrataCount,
      byFinish,
    },
    unmatchedStrata,
    remainingCauses: {
      interpretation:
        "Disjoint elapsed intervals attributed to activity. Elapsed cause totals do not prove avoidable delay or live improvement.",
      all: rankRealCauses(rows, questById, cutoff),
      baseline: rankRealCauses(baselineRows, questById, cutoff),
      corrected: rankRealCauses(correctedRows, questById, cutoff),
      unfinished: rankRealCauses(unfinishedRows, questById, cutoff),
      unscored: rankRealCauses(unscoredRows, questById, cutoff),
    },
    rows,
  }

  const verdict = evaluateVerdict(real)
  const sourceDigest = sha256({
    mode: "full",
    cutoff,
    historicalDigest: historicalAudit.sourceDigest,
    realDigest,
  })

  return {
    mode: "full",
    cutoff,
    cutoffIso: new Date(cutoff).toISOString(),
    sourceDigest,
    eligibilityRules: ELIGIBILITY_RULES,
    historicalAudit,
    historicalReplay,
    real,
    verdict,
  }
}

export function historicalOnlyReliability(cutoff: number, options: ReliabilityOptions = {}): ReliabilityReport {
  const historical = options.historical ?? readEvidence()
  const { historicalAudit, historicalReplay } = buildHistoricalSections(historical)
  const real = buildEmptyRealSection(
    cutoff,
    "Offline --historical-only run: real subsequent delivery evidence was intentionally not captured.",
  )
  const verdict = evaluateVerdict(real)
  const sourceDigest = sha256({
    mode: "historical-only",
    cutoff,
    historicalDigest: historicalAudit.sourceDigest,
    realDigest: null,
  })
  return {
    mode: "historical-only",
    cutoff,
    cutoffIso: new Date(cutoff).toISOString(),
    sourceDigest,
    eligibilityRules: ELIGIBILITY_RULES,
    historicalAudit,
    historicalReplay,
    real,
    verdict,
  }
}

function fmtNum(value: number | null, suffix = ""): string {
  if (value === null) return "unavailable"
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(2)
  return `${rounded}${suffix}`
}

function fmtSigned(value: number | null, suffix = ""): string {
  if (value === null) return "unavailable"
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(2)
  return `${value > 0 ? "+" : ""}${rounded}${suffix}`
}

function fmtInterval(u: UncertaintyInterval): string {
  if (u.lowPct === null || u.highPct === null) return "unavailable"
  return `[${u.lowPct.toFixed(1)}%, ${u.highPct.toFixed(1)}%] (${u.method})`
}

function fmtRecord(rec: Record<string, number>): string {
  const entries = Object.entries(rec).filter(([, v]) => v !== 0)
  return entries.length ? entries.map(([k, v]) => `${k}=${v}`).join(", ") : "none"
}

function fmtWorst(worst: readonly { id: string; overrunMs: number }[]): string {
  if (!worst.length) return "none"
  return worst.slice(0, 5).map(w => `${w.id} (+${w.overrunMs} ms)`).join(" | ")
}

function fmtCauseName(cause: Cause): string {
  return cause === "angel" ? "Angel" : cause
}

function formatBoundLine(label: string, b: BoundSummary): string[] {
  return [
    `  ${label}: ${b.hits}/${b.eligible} hits (${fmtNum(b.ratePct, "%")}), 95% CI ${fmtInterval(b.uncertainty)}`,
    `    Median signed ${fmtNum(b.medianSignedMs, " ms")}, median abs ${fmtNum(b.medianAbsoluteMs, " ms")}, overestimated ${b.overestimated}/${b.eligible} (${fmtNum(b.overestimationPct, "%")}, median ${fmtNum(b.medianOverestimationMs, " ms")}, max ${fmtNum(b.maxOverestimationMs, " ms")})`,
    `    Worst overruns: ${fmtWorst(b.worst)}`,
  ]
}

function formatCauseBucket(title: string, bucket: CauseRankingBucket): string[] {
  const lines = [`  ${title} (${bucket.quests} quests)`]
  if (!bucket.byElapsed.length) {
    lines.push("    none")
    return lines
  }
  for (const entry of bucket.byElapsed) {
    lines.push(
      `    ${fmtCauseName(entry.cause)}: ${entry.elapsedMs} ms across ${entry.quests} quests`
      + ` (mid overrun ${entry.midOverrunMs} ms/${entry.midOverrunQuests}q, high overrun ${entry.highOverrunMs} ms/${entry.highOverrunQuests}q)`,
    )
  }
  return lines
}

export function formatReliability(report: ReliabilityReport): string {
  const { historicalAudit: ha, historicalReplay: hr, real, verdict } = report
  const lines: string[] = [
    "First-ETA Reliability Report",
    `Mode: ${report.mode}`,
    `Cutoff: ${report.cutoff} (${report.cutoffIso})`,
    `Source digest: ${report.sourceDigest}`,
    `Comparable eligibility rules: ${report.eligibilityRules.eligibility}`,
    `Assignment rule: ${report.eligibilityRules.assignment}`,
    `Timing/error rule: ${report.eligibilityRules.timing}`,
    `Strata rule: ${report.eligibilityRules.strata}`,
    `Separation rule: ${report.eligibilityRules.separation}`,
    "",
    "=== 1. Historical Audit (Pinned Snapshot — Separate from Real Deliveries) ===",
    `Source: ${ha.source} (digest ${ha.sourceDigest})`,
    `Pinned cutoff: ${ha.cutoff} (${ha.cutoffIso})`,
    `Coverage: ${ha.coverage.total} quests (observed=${ha.coverage.evidence.observed}, reconstructed=${ha.coverage.evidence.reconstructed}, missing=${ha.coverage.evidence.missing})`,
    `Outcomes: ${fmtRecord(ha.coverage.outcomes)}`,
    `Unfinished: ${ha.coverage.unfinished}, overdue mid=${ha.coverage.midOverdue}, high=${ha.coverage.highOverdue}`,
    `Gaps: ${ha.gaps.join(" | ") || "none"}`,
    "",
    "=== 2. Historical Chronological Replay (Paired Holdout — Separate from Real Deliveries) ===",
    `Source: ${hr.source}, split at ${hr.split.splitAt} (${hr.split.splitIso})`,
    `Split: total=${hr.split.totalQuests}, fit=${hr.split.fitQuests}, holdout=${hr.split.holdoutQuests} (${hr.split.rule})`,
    `Baseline parity: ${hr.baselineParity.ok ? "ok" : "FAILED"} (checked=${hr.baselineParity.holdoutChecked})`,
    `Observed-verified cohort: n=${hr.cohorts.observedVerified.sampleSize} (mid eligible=${hr.cohorts.observedVerified.mid.eligible}, high eligible=${hr.cohorts.observedVerified.high.eligible})`,
    `Exploratory-proxy cohort: n=${hr.cohorts.exploratoryProxy.sampleSize} (mid eligible=${hr.cohorts.exploratoryProxy.mid.eligible}, high eligible=${hr.cohorts.exploratoryProxy.high.eligible})`,
    `  Exploratory mid hits: baseline ${hr.cohorts.exploratoryProxy.mid.baseline.hits}/${hr.cohorts.exploratoryProxy.mid.baseline.eligible} (${fmtNum(hr.cohorts.exploratoryProxy.mid.baseline.coveragePct, "%")}) -> corrected ${hr.cohorts.exploratoryProxy.mid.corrected.hits}/${hr.cohorts.exploratoryProxy.mid.corrected.eligible} (${fmtNum(hr.cohorts.exploratoryProxy.mid.corrected.coveragePct, "%")})`,
    `  Exploratory high hits: baseline ${hr.cohorts.exploratoryProxy.high.baseline.hits}/${hr.cohorts.exploratoryProxy.high.baseline.eligible} (${fmtNum(hr.cohorts.exploratoryProxy.high.baseline.coveragePct, "%")}) -> corrected ${hr.cohorts.exploratoryProxy.high.corrected.hits}/${hr.cohorts.exploratoryProxy.high.corrected.eligible} (${fmtNum(hr.cohorts.exploratoryProxy.high.corrected.coveragePct, "%")})`,
    "",
    "=== 3. Subsequent Real Deliveries ===",
    `Capture status: ${real.captureStatus} — ${real.captureNote}`,
    `Source: ${real.source ?? "unavailable"} (digest ${real.sourceDigest ?? "unavailable"})`,
    `Release boundaries: ${real.boundaries.length ? real.boundaries.map(b => `${b.version}@${b.ref} [${b.fromIso} .. ${b.toIso ?? "open"})${b.ambiguous ? " AMBIGUOUS" : ""}`).join(" | ") : "none"}`,
    `Boundary issues: ${real.boundaryIssues.join(" | ") || "none"}`,
    `Sample sizes: raw=${real.sampleSizes.rawQuests}, unique=${real.sampleSizes.uniqueQuests}, observed=${real.sampleSizes.observedFirstEstimates}, assigned=${real.sampleSizes.assignedQuests}, unscored=${real.sampleSizes.unscoredQuests}, qualifying subsequent=${real.sampleSizes.qualifyingSubsequentObservations}`,
    `By version: ${fmtRecord(real.sampleSizes.byVersion)}`,
    `By assignment status: ${fmtRecord(real.sampleSizes.byAssignmentStatus)}`,
    `By outcome: ${fmtRecord(real.sampleSizes.byOutcome)}`,
    `Exclusions: ${fmtRecord(real.exclusions)}`,
    `Open and pending: pending=${real.openOverdue.pending}, unfinished=${real.openOverdue.unfinished}, midOverdue=${real.openOverdue.midOverdue}, highOverdue=${real.openOverdue.highOverdue}`,
    `Gaps: ${real.gaps.join(" | ") || "none"}`,
  ]

  lines.push("", "Real cohorts (all qualifying observations, including unmatched workloads)")
  const cohortEntries = Object.values(real.cohorts)
  if (!cohortEntries.length) {
    lines.push("  none")
  } else {
    for (const c of cohortEntries) {
      lines.push(
        `Cohort ${c.version} (refs: ${c.refs.join(", ") || "none"}): assigned=${c.totalAssigned}, completed=${c.completed}, pending=${c.pending}, unfinished=${c.unfinished}, midOverdue=${c.midOverdue}, highOverdue=${c.highOverdue}, crossedRelease=${c.crossedRelease}`,
      )
      for (const finish of FINISH_KINDS) {
        const fs = c.byFinish[finish]
        if (fs.sampleSize === 0) continue
        lines.push(`  Finish ${finish} (n=${fs.sampleSize})`)
        lines.push(...formatBoundLine("  Midpoint", fs.mid))
        lines.push(...formatBoundLine("  Upper bound", fs.high))
      }
      if (c.completed === 0) {
        lines.push(...formatBoundLine("Midpoint", c.mid))
        lines.push(...formatBoundLine("Upper bound", c.high))
      }
    }
  }

  lines.push(
    "",
    `Comparable common-strata comparison (${real.comparable.baselineVersion ?? "unavailable"} vs ${real.comparable.correctedVersion ?? "unavailable"}, common strata=${real.comparable.commonStrataCount})`,
  )
  for (const finish of FINISH_KINDS) {
    const fc = real.comparable.byFinish[finish]
    lines.push(
      `  Finish ${finish}: common strata=${fc.commonStrata.length}, baseline=${fc.baselineCompleted}, corrected=${fc.correctedCompleted}`,
    )
    for (const [name, comp] of [["Midpoint", fc.mid], ["Upper bound", fc.high]] as const) {
      lines.push(
        `    ${name}: baseline ${comp.baseline.hits}/${comp.baseline.eligible} (${fmtNum(comp.baseline.ratePct, "%")}, CI ${fmtInterval(comp.baseline.uncertainty)})`
        + ` vs corrected ${comp.corrected.hits}/${comp.corrected.eligible} (${fmtNum(comp.corrected.ratePct, "%")}, CI ${fmtInterval(comp.corrected.uncertainty)})`
        + ` | delta rate=${fmtSigned(comp.delta.ratePctDelta, " pp")}, medSigned=${fmtSigned(comp.delta.medianSignedMsDelta, " ms")}, medAbs=${fmtSigned(comp.delta.medianAbsoluteMsDelta, " ms")}`,
      )
    }
  }

  lines.push("", `Unmatched workload strata: ${real.unmatchedStrata.length}`)
  for (const u of real.unmatchedStrata) {
    lines.push(
      `  ${u.finish} / ${u.stratum.key} (${u.presentIn}, n=${u.sampleSize}): mid ${u.mid.hits}/${u.mid.eligible} (${fmtNum(u.mid.ratePct, "%")}), high ${u.high.hits}/${u.high.eligible} (${fmtNum(u.high.ratePct, "%")})`,
    )
  }

  lines.push("", "Remaining cause rankings (disjoint intervals)", `  ${real.remainingCauses.interpretation}`)
  lines.push(...formatCauseBucket("All real", real.remainingCauses.all))
  lines.push(...formatCauseBucket("Baseline", real.remainingCauses.baseline))
  lines.push(...formatCauseBucket("Corrected", real.remainingCauses.corrected))
  lines.push(...formatCauseBucket("Unfinished", real.remainingCauses.unfinished))
  lines.push(...formatCauseBucket("Unscored", real.remainingCauses.unscored))

  lines.push(
    "",
    "=== 4. Live Improvement Verdict & Sufficiency ===",
    `Live improvement: ${verdict.liveImprovement} (sufficient=${verdict.sufficient ? "yes" : "no"})`,
    `Sufficiency rule (${verdict.sufficiencyRule.name}): ${verdict.sufficiencyRule.description}`,
    `Reasons: ${verdict.reasons.join(" | ") || "none"}`,
    `Follow-up (blockingRelease=${verdict.followUp.blockingRelease ? "yes" : "no"}, required=${verdict.followUp.required ? "yes" : "no"}): ${verdict.followUp.note}`,
    `  Rerun: ${verdict.followUp.command} (remaining comparable completions needed: baseline=${verdict.followUp.remainingNeeded.baseline}, corrected=${verdict.followUp.remainingNeeded.corrected})`,
  )

  return lines.join("\n").replace(/judging|judge/gi, "Angel")
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

export function parseCutoffIso(raw: string, now: number): { ok: true; cutoff: number } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!ISO_RE.test(trimmed)) {
    return { ok: false, error: `Invalid --as-of ISO timestamp: "${raw}". Expected full ISO-8601 timestamp with timezone (e.g. 2026-12-27T00:00:00Z).` }
  }
  const parsed = Date.parse(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 1e12 || parsed >= 1e13) {
    return { ok: false, error: `Invalid --as-of timestamp value: "${raw}".` }
  }
  if (parsed > now) {
    return {
      ok: false,
      error: `Future --as-of cutoff rejected (${trimmed} is after current time ${new Date(now).toISOString()}).`,
    }
  }
  return { ok: true, cutoff: parsed }
}

export type RunReliabilityDeps = {
  now?: () => number
  readRealFn?: (cutoff: number) => Promise<RealInput>
  readHistoricalFn?: () => Evidence
  stdout?: (line: string) => void
  stderr?: (line: string) => void
}

export async function runReliability(argv: string[], deps: RunReliabilityDeps = {}): Promise<number> {
  const now = deps.now ? deps.now() : Date.now()
  const stdout = deps.stdout ?? ((line: string) => console.log(line))
  const stderr = deps.stderr ?? ((line: string) => console.error(line))
  const loadReal = deps.readRealFn ?? readReal
  const loadHistorical = deps.readHistoricalFn ?? (() => readEvidence())

  let json = false
  let historicalOnly = false
  let asOfRaw: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--json" && !json) {
      json = true
    } else if (arg === "--historical-only" && !historicalOnly) {
      historicalOnly = true
    } else if (arg === "--as-of" && asOfRaw === undefined && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("-")) {
      asOfRaw = argv[++i]
    } else {
      stderr("Usage: bun deploy/eta-reliability.ts [--json] [--as-of ISO] [--historical-only]")
      return 2
    }
  }

  let cutoff = now
  if (asOfRaw !== undefined) {
    const parsed = parseCutoffIso(asOfRaw, now)
    if (!parsed.ok) {
      stderr(parsed.error)
      return 2
    }
    cutoff = parsed.cutoff
  }

  let historical: Evidence
  try {
    historical = loadHistorical()
  } catch (err) {
    stderr(`Failed to load pinned historical ETA evidence: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }

  if (historicalOnly) {
    const report = historicalOnlyReliability(cutoff, { historical })
    stdout(json ? JSON.stringify(report, null, 2) : formatReliability(report))
    return 0
  }

  let realInput: RealInput
  try {
    realInput = await loadReal(cutoff)
  } catch (err) {
    stderr(
      `Real ETA evidence capture failed (this is a capture error, not zero observations): ${err instanceof Error ? err.message : String(err)}`,
    )
    return 1
  }

  const report = reliability(realInput, { historical, cutoff })
  stdout(json ? JSON.stringify(report, null, 2) : formatReliability(report))
  return 0
}

if (import.meta.main) {
  process.exitCode = await runReliability(process.argv.slice(2))
}
