import { beginsWithPosted, MIN_FORECAST_QUESTS } from "../src/eta.ts"
import type { Quest, Task } from "../src/types.ts"
import { accuracy } from "./eta-accuracy.ts"
import { readEvidence, type Evidence, type Finish, type PromiseEvidence } from "./eta-evidence.ts"
import type { Cause } from "./eta-intervals.ts"
import { auditRows, type AuditRow } from "./eta-outcomes.ts"
import { rankDelays } from "./eta-rank.ts"
import { reconstruct, type ReconstructOptions } from "./eta-reconstruct.ts"

const MINUTE_MS = 60_000
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export type CohortKind = "observed-verified" | "exploratory-proxy" | "synthetic-control"

export type PairedOptions = {
  splitAt?: number
  syntheticControl?: boolean
  reconstructFn?: (
    q: Quest,
    quests: readonly Quest[],
    tasks: readonly Task[],
    cutoff: number,
    options?: ReconstructOptions,
  ) => PromiseEvidence | undefined
}

export type PredictionSnapshot = {
  midMin?: number
  highMin?: number
  midDueAt?: number
  highDueAt?: number
  midErrorMs?: number
  highErrorMs?: number
  midOverdue: boolean
  highOverdue: boolean
}

export type PairedRow = {
  id: string
  project: string
  questAt: number
  frozenAt: number | null
  startAt: number | null
  endAt: number
  cohort: CohortKind | "excluded"
  evidence: AuditRow["evidence"]
  condition: PromiseEvidence["condition"] | null
  target: PromiseEvidence["target"] | null
  finish: Finish["kind"]
  auditOutcome: AuditRow["outcome"]
  unfinished: boolean
  excludedReason: string | null
  midExcludedReason: string | null
  highExcludedReason: string | null
  baseline: PredictionSnapshot | null
  corrected: PredictionSnapshot | null
}

export type BoundMetrics = {
  eligible: number
  ids: string[]
  issuedAtById: Record<string, number>
  hits: number
  coveragePct: number | null
  medianSignedMs: number | null
  medianAbsoluteMs: number | null
  overestimated: number
  overestimationPct: number | null
  medianOverestimationMs: number | null
  maxOverestimationMs: number | null
  worst: { id: string; overrunMs: number }[]
}

export type PairedDelta = {
  eligible: number
  hitsDelta: number | null
  coveragePctDelta: number | null
  medianSignedMsDelta: number | null
  medianAbsoluteMsDelta: number | null
  medianPairedSignedDiffMs: number | null
  medianPairedAbsDiffMs: number | null
  overestimatedDelta: number | null
  overestimationPctDelta: number | null
  medianOverestimationMsDelta: number | null
  maxOverestimationMsDelta: number | null
  worstMissMsDelta: number | null
  improvedAbsCount: number
  worsenedAbsCount: number
  unchangedAbsCount: number
}

export type PairedBoundComparison = {
  eligible: number
  ids: string[]
  issuedAtById: Record<string, number>
  exclusions: Record<string, number>
  baseline: BoundMetrics
  corrected: BoundMetrics
  delta: PairedDelta
}

export type CohortReport = {
  kind: CohortKind
  label: string
  changesAuditEligibility: boolean
  sampleSize: number
  ids: string[]
  exclusions: Record<string, number>
  mid: PairedBoundComparison
  high: PairedBoundComparison
}

export type ObservedVerifiedCohortReport = CohortReport & {
  byFinish: Record<Finish["kind"], {
    sampleSize: number
    ids: string[]
    mid: PairedBoundComparison
    high: PairedBoundComparison
  }>
}

export type CauseEvidenceRow = {
  rank: number
  cause: Cause
  elapsedMs: number
  quests: number
  midOverrunMs: number
  midOverrunQuests: number
  highOverrunMs: number
  highOverrunQuests: number
  repairs: number[]
  supportStatus: "verified-repair" | "outstanding-repair" | "unsupported-cause"
  note: string
}

export type PairedReport = {
  source: string
  cutoff: number
  cutoffIso: string
  gaps: string[]
  split: {
    rule: string
    splitAt: number
    splitIso: string
    totalQuests: number
    fitQuests: number
    fitIds: string[]
    holdoutQuests: number
    holdoutIds: string[]
  }
  baselineParity: {
    ok: boolean
    auditTotal: number
    auditEligibleCompleted: number
    holdoutChecked: number
    mismatches: string[]
  }
  auditSummary: ReturnType<typeof accuracy>
  holdoutSummary: {
    total: number
    exclusions: Record<string, number>
    missingPredictions: { baseline: number; corrected: number; both: number }
    missingBounds: { baselineMid: number; correctedMid: number; baselineHigh: number; correctedHigh: number }
    censored: {
      total: number
      baselineMidOverdue: number
      correctedMidOverdue: number
      baselineHighOverdue: number
      correctedHighOverdue: number
    }
  }
  cohorts: {
    observedVerified: ObservedVerifiedCohortReport
    exploratoryProxy: CohortReport
    syntheticControl: CohortReport
  }
  causeEvidence: CauseEvidenceRow[]
  unsupportedRepairIndexes: number[]
  rows: PairedRow[]
}

function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function bump(map: Record<string, number>, key: string) {
  map[key] = (map[key] ?? 0) + 1
}

function validMinutes(startAt: number, mins?: number): number | undefined {
  if (mins === undefined) return undefined
  if (mins < 0 || !Number.isSafeInteger(startAt + mins * MINUTE_MS)) return undefined
  return startAt + mins * MINUTE_MS
}

function toPrediction(
  pred: PromiseEvidence | undefined,
  startAt: number | null,
  unfinished: boolean,
  cutoff: number,
  endAt: number,
): PredictionSnapshot | null {
  if (!pred) return null
  if (startAt === null) {
    return {
      ...(pred.midMin !== undefined && { midMin: pred.midMin }),
      ...(pred.highMin !== undefined && { highMin: pred.highMin }),
      midOverdue: false,
      highOverdue: false,
    }
  }
  if (pred.midMin !== undefined && pred.highMin !== undefined && pred.midMin > pred.highMin) {
    return null
  }
  const midDueAt = validMinutes(startAt, pred.midMin)
  const highDueAt = validMinutes(startAt, pred.highMin)
  if ((pred.midMin !== undefined && midDueAt === undefined) || (pred.highMin !== undefined && highDueAt === undefined)) {
    return null
  }
  return {
    ...(pred.midMin !== undefined && { midMin: pred.midMin }),
    ...(pred.highMin !== undefined && { highMin: pred.highMin }),
    ...(midDueAt !== undefined && { midDueAt }),
    ...(highDueAt !== undefined && { highDueAt }),
    ...(!unfinished && midDueAt !== undefined && { midErrorMs: endAt - midDueAt }),
    ...(!unfinished && highDueAt !== undefined && { highErrorMs: endAt - highDueAt }),
    midOverdue: unfinished && midDueAt !== undefined && cutoff > midDueAt,
    highOverdue: unfinished && highDueAt !== undefined && cutoff > highDueAt,
  }
}

function computeBoundMetrics(
  pairs: { id: string; issuedAt: number; errorMs: number }[],
): BoundMetrics {
  const ids = pairs.map(p => p.id)
  const issuedAtById: Record<string, number> = {}
  const errors: number[] = []
  const overestimations: number[] = []
  const worst: { id: string; overrunMs: number }[] = []

  for (const { id, issuedAt, errorMs } of pairs) {
    issuedAtById[id] = issuedAt
    errors.push(errorMs)
    if (errorMs > 0) worst.push({ id, overrunMs: errorMs })
    else if (errorMs < 0) overestimations.push(-errorMs)
  }

  const eligible = errors.length
  const hits = eligible - worst.length
  const overestimated = overestimations.length
  worst.sort((a, b) => b.overrunMs - a.overrunMs || compare(a.id, b.id))

  return {
    eligible,
    ids,
    issuedAtById,
    hits,
    coveragePct: eligible ? (100 * hits) / eligible : null,
    medianSignedMs: median(errors),
    medianAbsoluteMs: median(errors.map(Math.abs)),
    overestimated,
    overestimationPct: eligible ? (100 * overestimated) / eligible : null,
    medianOverestimationMs: eligible === 0 ? null : overestimated === 0 ? 0 : median(overestimations),
    maxOverestimationMs: eligible === 0 ? null : overestimated === 0 ? 0 : Math.max(...overestimations),
    worst,
  }
}

function compareBound(
  cohortRows: readonly PairedRow[],
  bound: "mid" | "high",
): PairedBoundComparison {
  const exclusions: Record<string, number> = {}
  const basePairs: { id: string; issuedAt: number; errorMs: number }[] = []
  const corrPairs: { id: string; issuedAt: number; errorMs: number }[] = []
  const signedDiffs: number[] = []
  const absDiffs: number[] = []
  let improvedAbsCount = 0
  let worsenedAbsCount = 0
  let unchangedAbsCount = 0

  for (const row of cohortRows) {
    const reason = bound === "mid" ? row.midExcludedReason : row.highExcludedReason
    if (reason) {
      bump(exclusions, reason)
      continue
    }
    const baseErr = bound === "mid" ? row.baseline?.midErrorMs : row.baseline?.highErrorMs
    const corrErr = bound === "mid" ? row.corrected?.midErrorMs : row.corrected?.highErrorMs
    if (row.frozenAt === null || baseErr === undefined || corrErr === undefined) {
      bump(exclusions, bound === "mid" ? "missing-mid-error" : "missing-high-error")
      continue
    }
    basePairs.push({ id: row.id, issuedAt: row.frozenAt, errorMs: baseErr })
    corrPairs.push({ id: row.id, issuedAt: row.frozenAt, errorMs: corrErr })
    signedDiffs.push(corrErr - baseErr)
    const absDelta = Math.abs(corrErr) - Math.abs(baseErr)
    absDiffs.push(absDelta)
    if (absDelta < 0) improvedAbsCount++
    else if (absDelta > 0) worsenedAbsCount++
    else unchangedAbsCount++
  }

  const baseline = computeBoundMetrics(basePairs)
  const corrected = computeBoundMetrics(corrPairs)
  const eligible = baseline.eligible
  const sub = (a: number | null, b: number | null) => (a === null || b === null ? null : a - b)
  const baseWorst = eligible > 0 ? (baseline.worst[0]?.overrunMs ?? 0) : null
  const corrWorst = eligible > 0 ? (corrected.worst[0]?.overrunMs ?? 0) : null

  const delta: PairedDelta = {
    eligible,
    hitsDelta: eligible ? corrected.hits - baseline.hits : null,
    coveragePctDelta: sub(corrected.coveragePct, baseline.coveragePct),
    medianSignedMsDelta: sub(corrected.medianSignedMs, baseline.medianSignedMs),
    medianAbsoluteMsDelta: sub(corrected.medianAbsoluteMs, baseline.medianAbsoluteMs),
    medianPairedSignedDiffMs: median(signedDiffs),
    medianPairedAbsDiffMs: median(absDiffs),
    overestimatedDelta: eligible ? corrected.overestimated - baseline.overestimated : null,
    overestimationPctDelta: sub(corrected.overestimationPct, baseline.overestimationPct),
    medianOverestimationMsDelta: sub(corrected.medianOverestimationMs, baseline.medianOverestimationMs),
    maxOverestimationMsDelta: sub(corrected.maxOverestimationMs, baseline.maxOverestimationMs),
    worstMissMsDelta: sub(corrWorst, baseWorst),
    improvedAbsCount,
    worsenedAbsCount,
    unchangedAbsCount,
  }

  return {
    eligible,
    ids: baseline.ids,
    issuedAtById: baseline.issuedAtById,
    exclusions,
    baseline,
    corrected,
    delta,
  }
}

function buildCohort(
  kind: CohortKind,
  label: string,
  changesAuditEligibility: boolean,
  rows: readonly PairedRow[],
): CohortReport {
  const cohortRows = rows.filter(r => r.cohort === kind)
  const mid = compareBound(cohortRows, "mid")
  const high = compareBound(cohortRows, "high")
  const exclusions: Record<string, number> = {}
  for (const [k, v] of Object.entries(mid.exclusions)) exclusions[`mid:${k}`] = v
  for (const [k, v] of Object.entries(high.exclusions)) exclusions[`high:${k}`] = v
  return {
    kind,
    label,
    changesAuditEligibility,
    sampleSize: cohortRows.length,
    ids: cohortRows.map(r => r.id),
    exclusions,
    mid,
    high,
  }
}

function causeNote(cause: Cause, repairs: readonly number[]): {
  supportStatus: CauseEvidenceRow["supportStatus"]
  note: string
} {
  if (repairs.length > 0) {
    const refs = repairs.map(n => `Q${n}`).join(", ")
    const detail = cause === "capacity"
      ? "builder turns"
      : cause === "retry"
        ? "dispatch"
        : cause === "deployment"
          ? "live tracking"
          : "repository history"
    return {
      supportStatus: "verified-repair",
      note: `Linked repair ${refs} (${detail}); repair links do not alone prove avoidable delay`,
    }
  }
  if (cause === "unknown") {
    return {
      supportStatus: "unsupported-cause",
      note: "Unattributed elapsed time or unpaired spans; unsupported as a specific repair target",
    }
  }
  if (cause === "owner") {
    return {
      supportStatus: "unsupported-cause",
      note: "Owner wait or decision time; outside automatic execution repair",
    }
  }
  if (cause === "work") {
    return {
      supportStatus: "unsupported-cause",
      note: "Productive build and planning time; not a defect without a separate regression",
    }
  }
  const reason = cause === "dependency"
    ? "dependency wait modeling and queue repair outstanding"
    : cause === "angel"
      ? "Angel review round cost modeling and repair outstanding"
      : "check duration and failure repair outstanding"
  return {
    supportStatus: "outstanding-repair",
    note: `No linked historical repair in manifest; ${reason}`,
  }
}

export function pairedReplay(data: Evidence, options: PairedOptions = {}): PairedReport {
  const runReconstruct = options.reconstructFn ?? reconstruct

  // Deduplicate and order chronologically identically to auditRows.
  const unique = new Map<string, Quest>()
  for (const q of data.quests) {
    if (q.at > data.cutoff) continue
    const previous = unique.get(q.id)
    if (!previous || (q.ended ?? q.at) > (previous.ended ?? previous.at)) unique.set(q.id, q)
  }
  const quests = [...unique.values()].sort((a, b) => a.at - b.at || compare(a.id, b.id))

  // Run the existing Q52 audit (explicitly baseline) for parity and rankings.
  const audit = auditRows(data)
  const auditById = new Map(audit.map(row => [row.id, row]))
  const auditSummary = accuracy(audit)
  const { rankings } = rankDelays(data.quests, audit, data.repairs)

  // Determine a fixed chronological holdout BEFORE scoring either estimator.
  const deliveredFull = quests
    .filter(q => q.state === "delivered" && !q.report && !q.small && beginsWithPosted(q)
      && q.ended !== undefined && q.at < q.ended && q.ended <= data.cutoff)
    .sort((a, b) => a.ended! - b.ended! || compare(a.id, b.id))

  let splitAt: number
  let splitRule: string
  if (options.splitAt !== undefined) {
    splitAt = options.splitAt
    splitRule = "Explicit fixed chronological split timestamp"
  } else if (deliveredFull.length <= MIN_FORECAST_QUESTS) {
    splitAt = data.cutoff
    splitRule = "Insufficient full-event delivered history beyond warm-up; holdout empty"
  } else {
    const fitDelivered = Math.max(MIN_FORECAST_QUESTS, Math.floor(deliveredFull.length / 2))
    splitAt = deliveredFull[fitDelivered - 1]!.ended!
    splitRule = `Fixed chronological split at completion of first ${fitDelivered}/${deliveredFull.length} full-event delivered quests; quests posted strictly after splitAt form the holdout`
  }

  const fitQuests = quests.filter(q => q.at <= splitAt)
  const holdoutQuests = quests.filter(q => q.at > splitAt)

  const exclusions: Record<string, number> = {}
  if (fitQuests.length) exclusions["reserved-fit"] = fitQuests.length
  const missingPredictions = { baseline: 0, corrected: 0, both: 0 }
  const missingBounds = { baselineMid: 0, correctedMid: 0, baselineHigh: 0, correctedHigh: 0 }
  const censored = {
    total: 0,
    baselineMidOverdue: 0,
    correctedMidOverdue: 0,
    baselineHighOverdue: 0,
    correctedHighOverdue: 0,
  }
  const parityMismatches: string[] = []
  let holdoutChecked = 0

  const rows: PairedRow[] = []

  for (const q of holdoutQuests) {
    const auditRow = auditById.get(q.id)!
    const fact = data.facts[q.id]

    let frozenAt: number | null = null
    let evidence: AuditRow["evidence"] = "missing"
    let condition: PromiseEvidence["condition"] | null = null
    let triggerAt: number | undefined
    let target: PromiseEvidence["target"] | null = null
    let basePred: PromiseEvidence | undefined
    let corrPred: PromiseEvidence | undefined

    if (fact?.first?.kind === "observed") {
      frozenAt = fact.first.at
      evidence = "observed"
      condition = fact.first.condition
      triggerAt = fact.first.triggerAt
      target = fact.first.target
      basePred = runReconstruct(q, quests, data.tasks, data.cutoff, { estimationVersion: "baseline", at: frozenAt })
      corrPred = runReconstruct(q, quests, data.tasks, data.cutoff, { estimationVersion: "corrected", at: frozenAt })
    } else {
      const baseFirst = runReconstruct(q, quests, data.tasks, data.cutoff, { estimationVersion: "baseline" })
      if (baseFirst) {
        frozenAt = baseFirst.at
        evidence = "reconstructed"
        condition = baseFirst.condition
        triggerAt = baseFirst.triggerAt
        target = baseFirst.target
        basePred = baseFirst
        corrPred = runReconstruct(q, quests, data.tasks, data.cutoff, { estimationVersion: "corrected", at: frozenAt })
      } else {
        const corrFirst = runReconstruct(q, quests, data.tasks, data.cutoff, { estimationVersion: "corrected" })
        if (corrFirst) {
          frozenAt = corrFirst.at
          evidence = "reconstructed"
          condition = corrFirst.condition
          triggerAt = corrFirst.triggerAt
          target = corrFirst.target
          basePred = undefined
          corrPred = corrFirst
        }
      }
    }

    const finishRecord = fact?.finish && fact.finish.at <= data.cutoff ? fact.finish : undefined
    const verifiedFinish = finishRecord && finishRecord.kind !== "unknown" ? finishRecord : undefined
    const terminal = q.ended === undefined || q.ended <= data.cutoff
    const stopped = terminal && q.state === "stopped"
    const delivered = terminal && q.state === "delivered"
    const unfinished = !stopped && !delivered && !verifiedFinish
    const terminalAt = stopped || delivered ? q.ended : undefined
    const endAt = stopped ? terminalAt ?? data.cutoff : verifiedFinish?.at ?? terminalAt ?? data.cutoff
    const finish: Finish["kind"] = verifiedFinish?.kind ?? "unknown"

    let startAt: number | null = null
    if (frozenAt !== null && condition !== null) {
      const rawStart = condition === "none" ? frozenAt : triggerAt
      if (rawStart !== undefined && Number.isSafeInteger(rawStart) && rawStart <= data.cutoff && rawStart >= frozenAt && rawStart <= endAt) {
        startAt = rawStart
      }
    }

    const baseline = toPrediction(basePred, startAt, unfinished, data.cutoff, endAt)
    const corrected = toPrediction(corrPred, startAt, unfinished, data.cutoff, endAt)

    // Baseline parity check against auditRows for reconstructed holdout quests when using production reconstruct.
    if (!options.reconstructFn && fact?.first?.kind !== "observed") {
      holdoutChecked++
      if (!basePred) {
        if (auditRow.evidence !== "missing") parityMismatches.push(`${q.id}: expected missing audit row, got ${auditRow.evidence}`)
      } else {
        if (auditRow.evidence !== "reconstructed" || auditRow.at !== basePred.at) {
          parityMismatches.push(`${q.id}: issuance mismatch (${auditRow.at} vs ${basePred.at})`)
        } else if (auditRow.midDueAt !== baseline?.midDueAt || auditRow.highDueAt !== baseline?.highDueAt) {
          parityMismatches.push(`${q.id}: deadline mismatch against auditRows`)
        }
      }
    }

    if (!baseline && !corrected) missingPredictions.both++
    else if (!baseline) missingPredictions.baseline++
    else if (!corrected) missingPredictions.corrected++

    if (baseline && baseline.midDueAt === undefined) missingBounds.baselineMid++
    if (corrected && corrected.midDueAt === undefined) missingBounds.correctedMid++
    if (baseline && baseline.highDueAt === undefined) missingBounds.baselineHigh++
    if (corrected && corrected.highDueAt === undefined) missingBounds.correctedHigh++

    if (unfinished) {
      censored.total++
      if (baseline?.midOverdue) censored.baselineMidOverdue++
      if (corrected?.midOverdue) censored.correctedMidOverdue++
      if (baseline?.highOverdue) censored.baselineHighOverdue++
      if (corrected?.highOverdue) censored.correctedHighOverdue++
    }

    let cohort: PairedRow["cohort"] = "excluded"
    let excludedReason: string | null = null

    if (!Number.isSafeInteger(endAt) || endAt < q.at || !Number.isSafeInteger(q.at)) {
      excludedReason = "invalid"
    } else if (stopped) {
      excludedReason = "stopped"
    } else if (unfinished) {
      excludedReason = "unfinished-censored"
    } else if (frozenAt === null) {
      excludedReason = "missing-both"
    } else if (startAt === null) {
      excludedReason = condition !== "none" && (triggerAt === undefined || triggerAt > data.cutoff) ? "pending" : "invalid"
    } else if (options.syntheticControl) {
      if (auditRow.outcome === "completed" || (delivered && terminalAt !== undefined && terminalAt <= data.cutoff)) {
        cohort = "synthetic-control"
      } else {
        excludedReason = auditRow.outcome
      }
    } else if (auditRow.evidence === "observed" && auditRow.outcome === "completed") {
      cohort = "observed-verified"
    } else if (auditRow.evidence === "observed") {
      if (auditRow.outcome === "unverified" && delivered && terminalAt !== undefined && terminalAt <= data.cutoff) {
        cohort = "exploratory-proxy"
      } else {
        excludedReason = auditRow.outcome
      }
    } else if (delivered && terminalAt !== undefined && terminalAt <= data.cutoff) {
      cohort = "exploratory-proxy"
    } else {
      excludedReason = auditRow.outcome
    }

    if (excludedReason) bump(exclusions, excludedReason)

    let midExcludedReason: string | null = excludedReason
    let highExcludedReason: string | null = excludedReason
    if (cohort !== "excluded") {
      if (!baseline && !corrected) {
        midExcludedReason = "missing-both"
        highExcludedReason = "missing-both"
      } else if (!baseline) {
        midExcludedReason = "missing-baseline"
        highExcludedReason = "missing-baseline"
      } else if (!corrected) {
        midExcludedReason = "missing-corrected"
        highExcludedReason = "missing-corrected"
      } else {
        if (baseline.midDueAt === undefined && corrected.midDueAt === undefined) midExcludedReason = "missing-both-mid"
        else if (baseline.midDueAt === undefined) midExcludedReason = "missing-baseline-mid"
        else if (corrected.midDueAt === undefined) midExcludedReason = "missing-corrected-mid"

        if (baseline.highDueAt === undefined && corrected.highDueAt === undefined) highExcludedReason = "missing-both-high"
        else if (baseline.highDueAt === undefined) highExcludedReason = "missing-baseline-high"
        else if (corrected.highDueAt === undefined) highExcludedReason = "missing-corrected-high"
      }
    }

    rows.push({
      id: q.id,
      project: q.project,
      questAt: q.at,
      frozenAt,
      startAt,
      endAt,
      cohort,
      evidence,
      condition,
      target,
      finish,
      auditOutcome: auditRow.outcome,
      unfinished,
      excludedReason,
      midExcludedReason,
      highExcludedReason,
      baseline,
      corrected,
    })
  }

  const observedBase = buildCohort(
    "observed-verified",
    "Observed verified completions (strict audit eligibility: observed first estimate + verified finish receipt matching promise target)",
    false,
    rows,
  )
  const observedRows = rows.filter(r => r.cohort === "observed-verified")
  const byFinish = {} as ObservedVerifiedCohortReport["byFinish"]
  for (const kind of ["live", "repository", "report", "unknown"] as const) {
    const subset = observedRows.filter(r => r.finish === kind)
    byFinish[kind] = {
      sampleSize: subset.length,
      ids: subset.map(r => r.id),
      mid: compareBound(subset, "mid"),
      high: compareBound(subset, "high"),
    }
  }
  const observedVerified: ObservedVerifiedCohortReport = { ...observedBase, byFinish }

  const exploratoryProxy = buildCohort(
    "exploratory-proxy",
    "Exploratory holdout (reconstructed estimates vs. historical recorded delivery markers; unverified finish kind, does not change audit eligibility or establish what the owner saw)",
    false,
    rows,
  )

  const syntheticControl = buildCohort(
    "synthetic-control",
    "Synthetic controls (controlled fixture verification only; never mixed with real observed or proxy cohorts)",
    false,
    rows,
  )

  const causeEvidence: CauseEvidenceRow[] = rankings.all.byElapsed.map((entry, index) => {
    const { supportStatus, note } = causeNote(entry.cause, entry.repairs)
    return {
      rank: index + 1,
      cause: entry.cause,
      elapsedMs: entry.elapsedMs,
      quests: entry.quests,
      midOverrunMs: entry.midOverrunMs,
      midOverrunQuests: entry.midOverrunQuests,
      highOverrunMs: entry.highOverrunMs,
      highOverrunQuests: entry.highOverrunQuests,
      repairs: entry.repairs,
      supportStatus,
      note,
    }
  })

  const auditEligibleCompleted = auditSummary.groups.reduce(
    (sum, g) => sum + Math.max(g.mid.eligible, g.high.eligible),
    0,
  )

  return {
    source: data.source,
    cutoff: data.cutoff,
    cutoffIso: new Date(data.cutoff).toISOString(),
    gaps: data.gaps,
    split: {
      rule: splitRule,
      splitAt,
      splitIso: new Date(splitAt).toISOString(),
      totalQuests: quests.length,
      fitQuests: fitQuests.length,
      fitIds: fitQuests.map(q => q.id),
      holdoutQuests: holdoutQuests.length,
      holdoutIds: holdoutQuests.map(q => q.id),
    },
    baselineParity: {
      ok: parityMismatches.length === 0,
      auditTotal: audit.length,
      auditEligibleCompleted,
      holdoutChecked,
      mismatches: parityMismatches,
    },
    auditSummary,
    holdoutSummary: {
      total: holdoutQuests.length,
      exclusions,
      missingPredictions,
      missingBounds,
      censored,
    },
    cohorts: {
      observedVerified,
      exploratoryProxy,
      syntheticControl,
    },
    causeEvidence,
    unsupportedRepairIndexes: rankings.unsupportedRepairIndexes,
    rows,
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

function fmtRecord(rec: Record<string, number>): string {
  const entries = Object.entries(rec)
  return entries.length ? entries.map(([k, v]) => `${k}=${v}`).join(", ") : "none"
}

function fmtWorst(worst: { id: string; overrunMs: number }[]): string {
  if (!worst.length) return "none"
  return worst.slice(0, 5).map(w => `${w.id} (+${w.overrunMs} ms)`).join(" | ")
}

function fmtCause(cause: Cause): string {
  return cause === "angel" ? "Angel" : cause
}

function formatBound(name: string, comp: PairedBoundComparison): string[] {
  const lines = [
    `  ${name}: ${comp.eligible} paired eligible${comp.ids.length ? ` [${comp.ids.join(", ")}]` : ""}`,
    `    Exclusions: ${fmtRecord(comp.exclusions)}`,
  ]
  for (const [label, m] of [["Baseline", comp.baseline], ["Corrected", comp.corrected]] as const) {
    lines.push(
      `    ${label}: ${m.hits}/${m.eligible} hits (${fmtNum(m.coveragePct, "%")})`
      + `, median signed ${fmtNum(m.medianSignedMs, " ms")}`
      + `, median abs ${fmtNum(m.medianAbsoluteMs, " ms")}`
      + `, overestimated ${m.overestimated}/${m.eligible} (${fmtNum(m.overestimationPct, "%")}`
      + `, median ${fmtNum(m.medianOverestimationMs, " ms")}, max ${fmtNum(m.maxOverestimationMs, " ms")})`,
      `      Worst late misses: ${fmtWorst(m.worst)}`,
    )
  }
  const d = comp.delta
  lines.push(
    `    Paired delta (corrected - baseline): hits ${fmtSigned(d.hitsDelta)}`
    + `, coverage ${fmtSigned(d.coveragePctDelta, " pp")}`
    + `, median signed ${fmtSigned(d.medianSignedMsDelta, " ms")}`
    + `, median abs ${fmtSigned(d.medianAbsoluteMsDelta, " ms")}`
    + `, paired signed diff ${fmtSigned(d.medianPairedSignedDiffMs, " ms")}`
    + `, paired abs diff ${fmtSigned(d.medianPairedAbsDiffMs, " ms")}`
    + `, overestimation ${fmtSigned(d.overestimationPctDelta, " pp")}`
    + ` (${fmtSigned(d.medianOverestimationMsDelta, " ms")} median)`
    + `, worst miss ${fmtSigned(d.worstMissMsDelta, " ms")}`
    + `, abs improved/worsened/unchanged ${d.improvedAbsCount}/${d.worsenedAbsCount}/${d.unchangedAbsCount}`,
  )
  return lines
}

function formatCohort(cohort: CohortReport): string[] {
  return [
    "",
    `${cohort.kind}: ${cohort.label}`,
    `  Changes audit eligibility: ${cohort.changesAuditEligibility ? "yes" : "no"}`,
    `  Cohort sample size: ${cohort.sampleSize}${cohort.ids.length ? ` [${cohort.ids.join(", ")}]` : " (empty)"}`,
    ...formatBound("Midpoint", cohort.mid),
    ...formatBound("Upper bound", cohort.high),
  ]
}

export function formatPaired(report: PairedReport): string {
  const { split, baselineParity, holdoutSummary, cohorts } = report
  const lines = [
    "Paired first-ETA chronological replay",
    `Source: ${report.source}`,
    `Cutoff: ${report.cutoff} (${report.cutoffIso})`,
    `Gaps: ${report.gaps.join(" | ") || "none"}`,
    `Chronological holdout split: ${split.splitAt} (${split.splitIso}) — ${split.rule}`,
    `  Total quests: ${split.totalQuests}, reserved for fitting: ${split.fitQuests}, holdout: ${split.holdoutQuests}`,
    `  Holdout IDs: ${split.holdoutIds.join(", ") || "none"}`,
    `Baseline parity: ${baselineParity.ok ? "ok" : "FAILED"} (audit quests: ${baselineParity.auditTotal}, audit verified eligible: ${baselineParity.auditEligibleCompleted}, holdout checked: ${baselineParity.holdoutChecked})`,
    `Holdout exclusions: ${fmtRecord(holdoutSummary.exclusions)}`,
    `Missing predictions: baseline=${holdoutSummary.missingPredictions.baseline}, corrected=${holdoutSummary.missingPredictions.corrected}, both=${holdoutSummary.missingPredictions.both}`,
    `Missing bounds: baselineMid=${holdoutSummary.missingBounds.baselineMid}, correctedMid=${holdoutSummary.missingBounds.correctedMid}, baselineHigh=${holdoutSummary.missingBounds.baselineHigh}, correctedHigh=${holdoutSummary.missingBounds.correctedHigh}`,
    `Censored (unfinished): ${holdoutSummary.censored.total} (baseline mid/high overdue: ${holdoutSummary.censored.baselineMidOverdue}/${holdoutSummary.censored.baselineHighOverdue}, corrected mid/high overdue: ${holdoutSummary.censored.correctedMidOverdue}/${holdoutSummary.censored.correctedHighOverdue})`,
    ...formatCohort(cohorts.observedVerified),
    ...formatCohort(cohorts.exploratoryProxy),
    ...formatCohort(cohorts.syntheticControl),
    "",
    "Cause evidence table (ranked by attributed elapsed time)",
    "| Rank | Cause | Elapsed ms | Quests | Mid overrun ms | High overrun ms | Repairs | Status | Note |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ]
  for (const row of report.causeEvidence) {
    const refs = row.repairs.map(n => `Q${n}`).join(", ") || "none"
    lines.push(
      `| ${row.rank} | ${fmtCause(row.cause)} | ${row.elapsedMs} | ${row.quests} | ${row.midOverrunMs} | ${row.highOverrunMs} | ${refs} | ${row.supportStatus} | ${row.note} |`,
    )
  }
  lines.push(`Unsupported repair indexes: ${report.unsupportedRepairIndexes.join(", ") || "none"}`)
  return lines.join("\n").replace(/judging|judge/gi, "Angel")
}

export async function runPaired(argv: string[]) {
  let path: string | undefined
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--json" && !json) json = true
    else if (arg === "--file" && path === undefined && argv[i + 1] && !argv[i + 1]!.startsWith("-")) {
      path = argv[++i]
    } else {
      console.error("Usage: bun deploy/eta-paired.ts [--file PATH] [--json]")
      process.exitCode = 2
      return
    }
  }

  try {
    const data = readEvidence(path)
    const report = pairedReplay(data)
    console.log(json ? JSON.stringify(report, null, 2) : formatPaired(report))
  } catch {
    console.error("Paired ETA replay failed. Supply a readable, sanitized snapshot of real Ichor history.")
    process.exitCode = 1
  }
}

if (import.meta.main) {
  await runPaired(process.argv.slice(2))
}
