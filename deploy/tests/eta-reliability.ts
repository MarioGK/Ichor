import assert from "node:assert/strict"
import { join } from "node:path"
import type { Happened, Quest } from "../../src/types.ts"
import { accuracy } from "../eta-accuracy.ts"
import { readEvidence, type Evidence, type Finish, type PromiseEvidence } from "../eta-evidence.ts"
import { auditRows } from "../eta-outcomes.ts"
import { pairedReplay } from "../eta-paired.ts"
import type { EtaBoundary, RealInput } from "../eta-reliability.ts"

const cli = join(import.meta.dir, "..", "eta-reliability.ts")
assert.ok(await Bun.file(cli).exists(), "The ETA audit needs the reliability report command")
const {
  formatReliability,
  historicalOnlyReliability,
  parseCutoffIso,
  reliability,
  runReliability,
  SUFFICIENCY_RULE,
} = await import("../eta-reliability.ts")

const MIN = 60_000
const T0 = 1_800_000_000_000
const B_BASE = T0
const B_CORR = T0 + 100 * MIN

const defaultBoundaries: EtaBoundary[] = [
  { version: "baseline", at: B_BASE, ref: "sha-baseline-1" },
  { version: "corrected", at: B_CORR, ref: "sha-corrected-2" },
]

function makeQuest(
  id: string,
  n: number,
  at: number,
  overrides: Partial<Quest> = {},
  events?: Happened[],
): Quest {
  return {
    id,
    n,
    project: "live-proj",
    title: "",
    goal: "",
    at,
    state: "delivered",
    round: 1,
    events: events ?? [{ what: "posted", at }],
    ...overrides,
  }
}

function makeEvidence(
  cutoff: number,
  quests: Quest[],
  facts: Evidence["facts"],
  gaps: string[] = [],
): Evidence {
  return {
    source: "live-ichor-real",
    cutoff,
    gaps,
    quests,
    tasks: [],
    facts,
    repairs: [],
  }
}

function makeRealInput(
  cutoff: number,
  quests: Quest[],
  facts: Evidence["facts"],
  versions: Record<string, string>,
  boundaries: EtaBoundary[] = defaultBoundaries,
  gaps: string[] = [],
): RealInput {
  return {
    evidence: makeEvidence(cutoff, quests, facts, gaps),
    versions,
    boundaries,
  }
}

const pinnedHistorical = readEvidence()

// 1. Boundary equality & pre-release issuance with later delivery (crossing release)
{
  const cutoff = B_CORR + 120 * MIN
  // Issued at B_CORR - 1 (last ms of baseline), delivered after B_CORR (crossing release)
  const qPre = makeQuest("real-q1", 1, B_CORR - 10 * MIN, { ended: B_CORR + 20 * MIN })
  // Issued at exact B_CORR (boundary equality -> corrected)
  const qEq = makeQuest("real-q2", 2, B_CORR, { ended: B_CORR + 15 * MIN })
  // Issued at exact B_BASE (boundary equality -> baseline)
  const qBaseEq = makeQuest("real-q3", 3, B_BASE, { ended: B_BASE + 12 * MIN })

  const input = makeRealInput(
    cutoff,
    [qPre, qEq, qBaseEq],
    {
      "real-q1": {
        first: { kind: "observed", at: B_CORR - 1, midMin: 15, highMin: 30, condition: "none", target: "live" },
        finish: { kind: "live", at: B_CORR + 20 * MIN },
        gaps: [],
      },
      "real-q2": {
        first: { kind: "observed", at: B_CORR, midMin: 20, highMin: 40, condition: "none", target: "live" },
        finish: { kind: "live", at: B_CORR + 15 * MIN },
        gaps: [],
      },
      "real-q3": {
        first: { kind: "observed", at: B_BASE, midMin: 10, highMin: 20, condition: "none", target: "live" },
        finish: { kind: "live", at: B_BASE + 12 * MIN },
        gaps: [],
      },
    },
    {
      "real-q1": "baseline",
      "real-q2": "corrected",
      "real-q3": "baseline",
    },
  )

  const report = reliability(input, { historical: pinnedHistorical })
  const byId = new Map(report.real.rows.map(r => [r.id, r]))

  assert.equal(byId.get("real-q1")?.assignedVersion, "baseline", "Pre-release issuance must stay in baseline despite post-release delivery")
  assert.equal(byId.get("real-q1")?.crossedRelease, true, "Crossing release must be flagged")
  assert.equal(byId.get("real-q2")?.assignedVersion, "corrected", "Exact boundary equality issuedAt === boundary.at must assign to new version")
  assert.equal(byId.get("real-q2")?.crossedRelease, false)
  assert.equal(byId.get("real-q3")?.assignedVersion, "baseline", "Exact start boundary equality must assign to baseline")
  assert.equal(report.real.cohorts["baseline"]?.crossedRelease, 1)
  assert.equal(report.real.cohorts["baseline"]?.completed, 2)
  assert.equal(report.real.cohorts["corrected"]?.completed, 1)
  assert.equal(report.real.sampleSizes.qualifyingSubsequentObservations, 1)
}

// 2. Unknown versions, version mismatches, missing versions, boundary gaps & ambiguous boundaries
{
  const B_AMB = B_CORR + 50 * MIN
  const cutoff = B_AMB + 60 * MIN
  const boundaries: EtaBoundary[] = [
    ...defaultBoundaries,
    { version: "corrected", at: B_AMB, ref: "sha-amb-1" },
    { version: "v3", at: B_AMB, ref: "sha-amb-2" },
  ]

  const qGap = makeQuest("real-gap", 1, B_BASE - 20 * MIN, { ended: B_BASE - 5 * MIN })
  const qMissingVer = makeQuest("real-nover", 2, B_CORR + 5 * MIN, { ended: B_CORR + 15 * MIN })
  const qUnknownVer = makeQuest("real-unk", 3, B_CORR + 10 * MIN, { ended: B_CORR + 20 * MIN })
  const qMismatch = makeQuest("real-mis", 4, B_CORR + 12 * MIN, { ended: B_CORR + 22 * MIN })
  const qAmbig = makeQuest("real-amb", 5, B_AMB + 5 * MIN, { ended: B_AMB + 15 * MIN })

  const mkFact = (at: number, endAt: number) => ({
    first: { kind: "observed" as const, at, midMin: 15, highMin: 30, condition: "none" as const, target: "done" as const },
    finish: { kind: "repository" as const, at: endAt },
    gaps: [],
  })

  const input = makeRealInput(
    cutoff,
    [qGap, qMissingVer, qUnknownVer, qMismatch, qAmbig],
    {
      "real-gap": mkFact(B_BASE - 20 * MIN, B_BASE - 5 * MIN),
      "real-nover": mkFact(B_CORR + 5 * MIN, B_CORR + 15 * MIN),
      "real-unk": mkFact(B_CORR + 10 * MIN, B_CORR + 20 * MIN),
      "real-mis": mkFact(B_CORR + 12 * MIN, B_CORR + 22 * MIN),
      "real-amb": mkFact(B_AMB + 5 * MIN, B_AMB + 15 * MIN),
    },
    {
      "real-gap": "baseline",
      "real-unk": "experimental-99",
      "real-mis": "baseline",
      "real-amb": "corrected",
    },
    boundaries,
  )

  const report = reliability(input, { historical: pinnedHistorical })
  const byId = new Map(report.real.rows.map(r => [r.id, r]))

  assert.equal(byId.get("real-gap")?.assignmentStatus, "boundary-gap")
  assert.equal(byId.get("real-gap")?.assignedVersion, null)
  assert.equal(byId.get("real-nover")?.assignmentStatus, "missing-version")
  assert.equal(byId.get("real-unk")?.assignmentStatus, "unknown-version")
  assert.equal(byId.get("real-mis")?.assignmentStatus, "version-mismatch")
  assert.equal(byId.get("real-amb")?.assignmentStatus, "ambiguous-boundary")

  assert.equal(report.real.sampleSizes.assignedQuests, 0)
  assert.equal(report.real.sampleSizes.unscoredQuests, 5)
  assert.ok(report.real.boundaryIssues.length >= 1, "Ambiguous boundary conflict must be reported")
  assert.equal(report.real.remainingCauses.unscored.quests, 5)
  assert.equal(report.verdict.liveImprovement, "unproven")
}

// 3. Unmatched workloads & finish separation (live, repository, report kept separate)
{
  const cutoff = B_CORR + 120 * MIN
  // Baseline has only a repository (done) completion with condition=none
  const qBaseRepo = makeQuest("u-b-repo", 1, B_BASE + 10 * MIN, { ended: B_BASE + 20 * MIN })
  // Corrected has:
  // - one matching repository (done) completion (same stratum)
  // - one unmatched live completion (no baseline live)
  // - one unmatched report completion (no baseline report)
  // - one unmatched repository completion with condition=go (different stratum)
  const qCorrRepo = makeQuest("u-c-repo", 2, B_CORR + 10 * MIN, { ended: B_CORR + 18 * MIN })
  const qCorrLive = makeQuest("u-c-live", 3, B_CORR + 15 * MIN, { ended: B_CORR + 25 * MIN })
  const qCorrReport = makeQuest("u-c-rep", 4, B_CORR + 20 * MIN, { ended: B_CORR + 28 * MIN })
  const qCorrGo = makeQuest("u-c-go", 5, B_CORR + 25 * MIN, { ended: B_CORR + 40 * MIN })

  const input = makeRealInput(
    cutoff,
    [qBaseRepo, qCorrRepo, qCorrLive, qCorrReport, qCorrGo],
    {
      "u-b-repo": {
        first: { kind: "observed", at: B_BASE + 10 * MIN, midMin: 12, highMin: 25, condition: "none", target: "done" },
        finish: { kind: "repository", at: B_BASE + 20 * MIN },
        gaps: [],
      },
      "u-c-repo": {
        first: { kind: "observed", at: B_CORR + 10 * MIN, midMin: 12, highMin: 25, condition: "none", target: "done" },
        finish: { kind: "repository", at: B_CORR + 18 * MIN },
        gaps: [],
      },
      "u-c-live": {
        first: { kind: "observed", at: B_CORR + 15 * MIN, midMin: 15, highMin: 30, condition: "none", target: "live" },
        finish: { kind: "live", at: B_CORR + 25 * MIN },
        gaps: [],
      },
      "u-c-rep": {
        first: { kind: "observed", at: B_CORR + 20 * MIN, midMin: 10, highMin: 20, condition: "none", target: "report" },
        finish: { kind: "report", at: B_CORR + 28 * MIN },
        gaps: [],
      },
      "u-c-go": {
        first: { kind: "observed", at: B_CORR + 25 * MIN, midMin: 10, highMin: 20, condition: "go", triggerAt: B_CORR + 30 * MIN, target: "done" },
        finish: { kind: "repository", at: B_CORR + 40 * MIN },
        gaps: [],
      },
    },
    {
      "u-b-repo": "baseline",
      "u-c-repo": "corrected",
      "u-c-live": "corrected",
      "u-c-rep": "corrected",
      "u-c-go": "corrected",
    },
  )

  const report = reliability(input, { historical: pinnedHistorical })
  // All 4 qualifying corrected observations appear in the corrected cohort even when unmatched
  assert.equal(report.real.cohorts["corrected"]?.completed, 4)
  assert.equal(report.real.cohorts["corrected"]?.byFinish.live.sampleSize, 1)
  assert.equal(report.real.cohorts["corrected"]?.byFinish.repository.sampleSize, 2)
  assert.equal(report.real.cohorts["corrected"]?.byFinish.report.sampleSize, 1)

  // Comparable section compares ONLY common strata and keeps finish kinds separate
  assert.equal(report.real.comparable.commonStrataCount, 1)
  assert.equal(report.real.comparable.byFinish.repository.baselineCompleted, 1)
  assert.equal(report.real.comparable.byFinish.repository.correctedCompleted, 1)
  assert.equal(report.real.comparable.byFinish.live.correctedCompleted, 0)
  assert.equal(report.real.comparable.byFinish.report.correctedCompleted, 0)

  // Unmatched strata are explicitly visible
  assert.equal(report.real.unmatchedStrata.length, 3)
  assert.ok(report.real.unmatchedStrata.every(u => u.presentIn === "corrected-only"))
  assert.equal(report.verdict.liveImprovement, "unproven")
}

// 4. Duplicate IDs (no double counting)
{
  const cutoff = B_CORR + 60 * MIN
  const qOlder = makeQuest("dup-1", 1, B_CORR + 5 * MIN, { state: "working", ended: undefined }, [
    { what: "posted", at: B_CORR + 5 * MIN },
  ])
  const qNewer = makeQuest("dup-1", 1, B_CORR + 5 * MIN, { state: "delivered", ended: B_CORR + 20 * MIN }, [
    { what: "posted", at: B_CORR + 5 * MIN },
    { what: "delivered", at: B_CORR + 20 * MIN },
  ])

  const input = makeRealInput(
    cutoff,
    [qOlder, qNewer, qOlder],
    {
      "dup-1": {
        first: { kind: "observed", at: B_CORR + 5 * MIN, midMin: 20, highMin: 30, condition: "none", target: "live" },
        finish: { kind: "live", at: B_CORR + 20 * MIN },
        gaps: [],
      },
    },
    { "dup-1": "corrected" },
  )

  const report = reliability(input, { historical: pinnedHistorical })
  assert.equal(report.real.sampleSizes.rawQuests, 3)
  assert.equal(report.real.sampleSizes.duplicateQuestsRemoved, 2)
  assert.equal(report.real.sampleSizes.uniqueQuests, 1)
  assert.equal(report.real.rows.length, 1)
  assert.equal(report.real.cohorts["corrected"]?.completed, 1)
  assert.equal(report.real.cohorts["corrected"]?.mid.eligible, 1)
  assert.equal(report.real.cohorts["corrected"]?.mid.ids.length, 1)
}

// 5. Future perturbations MUST NOT alter earlier issuance, strata, assignment, deadlines, or scores
{
  const cutoffT1 = B_CORR + 40 * MIN
  const issuedAt = B_CORR + 5 * MIN
  const cleanQuest = makeQuest(
    "fp-1",
    1,
    B_CORR + 5 * MIN,
    { state: "working", ended: undefined, small: true },
    [{ what: "posted", at: B_CORR + 5 * MIN }],
  )
  const cleanInput = makeRealInput(
    cutoffT1,
    [cleanQuest],
    {
      "fp-1": {
        first: { kind: "observed", at: issuedAt, midMin: 10, highMin: 20, condition: "none", target: "live" },
        gaps: [],
      },
    },
    { "fp-1": "corrected" },
  )

  // Perturb with future promotion (large), future plan/files/round/behind, future delivery, future quest, future boundary
  const perturbedQuest = makeQuest(
    "fp-1",
    1,
    B_CORR + 5 * MIN,
    {
      state: "delivered",
      ended: cutoffT1 + 30 * MIN,
      small: false,
      large: { at: issuedAt + 10 * MIN, why: "promoted later" },
      round: 5,
      behind: [99],
      after: [88],
      files: ["a.ts", "b.ts", "c.ts"],
      plan: { summary: "future", risks: [], assumed: [], tests: [], hard: 4 },
    },
    [
      { what: "posted", at: B_CORR + 5 * MIN },
      { what: "large", at: issuedAt + 10 * MIN },
      { what: "planned", at: issuedAt + 12 * MIN },
      { what: "waits", at: issuedAt + 13 * MIN, cause: "quest" },
      { what: "judge", at: cutoffT1 + 10 * MIN },
      { what: "delivered", at: cutoffT1 + 30 * MIN },
    ],
  )
  const futureQuest = makeQuest("fp-future", 2, cutoffT1 + 5 * MIN, { ended: cutoffT1 + 25 * MIN })
  const perturbedInput = makeRealInput(
    cutoffT1,
    [perturbedQuest, futureQuest],
    {
      "fp-1": {
        first: { kind: "observed", at: issuedAt, midMin: 10, highMin: 20, condition: "none", target: "live" },
        finish: { kind: "live", at: cutoffT1 + 30 * MIN },
        gaps: [],
      },
      "fp-future": {
        first: { kind: "observed", at: cutoffT1 + 5 * MIN, midMin: 15, highMin: 30, condition: "none", target: "live" },
        finish: { kind: "live", at: cutoffT1 + 25 * MIN },
        gaps: [],
      },
    },
    { "fp-1": "corrected", "fp-future": "v99" },
    [...defaultBoundaries, { version: "v99", at: cutoffT1 + 1, ref: "sha-future" }],
  )

  const rClean = reliability(cleanInput, { historical: pinnedHistorical })
  const rPerturbed = reliability(perturbedInput, { historical: pinnedHistorical })

  assert.deepEqual(rPerturbed.real.rows, rClean.real.rows, "Future perturbations must not alter row assignment, stratum, deadlines, or outcome")
  assert.deepEqual(rPerturbed.real.boundaries, rClean.real.boundaries, "Future boundaries after cutoff must not alter activation intervals")
  assert.equal(rPerturbed.real.rows[0]?.stratum?.workloadClass, "small:pre-plan:unblocked")
  assert.equal(rPerturbed.real.sampleSizes.futureExcludedQuests, 1)
}

// 6. Missing bounds (mid-only, high-only, neither) & null means unavailable
{
  const cutoff = B_CORR + 90 * MIN
  const qMidOnly = makeQuest("mb-mid", 1, B_CORR + 5 * MIN, { ended: B_CORR + 15 * MIN })
  const qHighOnly = makeQuest("mb-high", 2, B_CORR + 10 * MIN, { ended: B_CORR + 35 * MIN })
  const qNone = makeQuest("mb-none", 3, B_CORR + 15 * MIN, { ended: B_CORR + 25 * MIN })

  const input = makeRealInput(
    cutoff,
    [qMidOnly, qHighOnly, qNone],
    {
      "mb-mid": {
        first: { kind: "observed", at: B_CORR + 5 * MIN, midMin: 15, condition: "none", target: "done" },
        finish: { kind: "repository", at: B_CORR + 15 * MIN },
        gaps: [],
      },
      "mb-high": {
        first: { kind: "observed", at: B_CORR + 10 * MIN, highMin: 20, condition: "none", target: "done" },
        finish: { kind: "repository", at: B_CORR + 35 * MIN },
        gaps: [],
      },
      "mb-none": {
        first: { kind: "observed", at: B_CORR + 15 * MIN, condition: "none", target: "done" },
        finish: { kind: "repository", at: B_CORR + 25 * MIN },
        gaps: [],
      },
    },
    { "mb-mid": "corrected", "mb-high": "corrected", "mb-none": "corrected" },
  )

  const report = reliability(input, { historical: pinnedHistorical })
  const corr = report.real.cohorts["corrected"]!
  assert.equal(corr.mid.eligible, 1)
  assert.equal(corr.mid.hits, 1)
  assert.equal(corr.high.eligible, 1)
  assert.equal(corr.high.hits, 0)
  assert.equal(corr.high.worst[0]?.id, "mb-high")
  assert.equal(corr.high.worst[0]?.overrunMs, 5 * MIN)

  const byId = new Map(report.real.rows.map(r => [r.id, r]))
  assert.equal(byId.get("mb-mid")?.stratum?.boundAvailability, "mid-only")
  assert.equal(byId.get("mb-high")?.stratum?.boundAvailability, "high-only")
  assert.equal(byId.get("mb-none")?.outcome, "missing")
  assert.equal(byId.get("mb-none")?.stratum?.boundAvailability, "none")

  // Empty finish kind must return null for unavailable metrics & uncertainty
  assert.equal(corr.byFinish.live.mid.ratePct, null)
  assert.equal(corr.byFinish.live.mid.uncertainty.lowPct, null)
  assert.equal(corr.byFinish.live.mid.medianSignedMs, null)
}

// 7. Zero and sparse samples (unproven + Wilson uncertainty + nonblocking follow-up)
{
  const zeroInput = makeRealInput(B_CORR + 10 * MIN, [], {}, {})
  const zeroReport = reliability(zeroInput, { historical: pinnedHistorical })
  assert.equal(zeroReport.real.captureStatus, "captured")
  assert.equal(zeroReport.real.sampleSizes.uniqueQuests, 0)
  assert.equal(zeroReport.real.comparable.byFinish.live.mid.baseline.ratePct, null)
  assert.equal(zeroReport.real.comparable.byFinish.live.mid.corrected.uncertainty.lowPct, null)
  assert.equal(zeroReport.verdict.liveImprovement, "unproven")
  assert.equal(zeroReport.verdict.sufficient, false)
  assert.equal(zeroReport.verdict.followUp.blockingRelease, false)
  assert.equal(zeroReport.verdict.followUp.required, true)
  assert.equal(zeroReport.verdict.followUp.remainingNeeded.baseline, SUFFICIENCY_RULE.minComparableBaselinePerBound)
  assert.equal(zeroReport.verdict.followUp.remainingNeeded.corrected, SUFFICIENCY_RULE.minComparableCorrectedPerBound)

  // Sparse: 2 baseline + 2 corrected on common stratum (100% hit rate in corrected, 0% in baseline -> STILL unproven!)
  const cutoff = B_CORR + 120 * MIN
  const sparseQuests = [
    makeQuest("sp-b1", 1, B_BASE + 10 * MIN, { ended: B_BASE + 40 * MIN }),
    makeQuest("sp-b2", 2, B_BASE + 20 * MIN, { ended: B_BASE + 55 * MIN }),
    makeQuest("sp-c1", 3, B_CORR + 10 * MIN, { ended: B_CORR + 18 * MIN }),
    makeQuest("sp-c2", 4, B_CORR + 20 * MIN, { ended: B_CORR + 29 * MIN }),
  ]
  const sparseFacts: Evidence["facts"] = {
    "sp-b1": { first: { kind: "observed", at: B_BASE + 10 * MIN, midMin: 15, highMin: 25, condition: "none", target: "live" }, finish: { kind: "live", at: B_BASE + 40 * MIN }, gaps: [] },
    "sp-b2": { first: { kind: "observed", at: B_BASE + 20 * MIN, midMin: 15, highMin: 25, condition: "none", target: "live" }, finish: { kind: "live", at: B_BASE + 55 * MIN }, gaps: [] },
    "sp-c1": { first: { kind: "observed", at: B_CORR + 10 * MIN, midMin: 15, highMin: 25, condition: "none", target: "live" }, finish: { kind: "live", at: B_CORR + 18 * MIN }, gaps: [] },
    "sp-c2": { first: { kind: "observed", at: B_CORR + 20 * MIN, midMin: 15, highMin: 25, condition: "none", target: "live" }, finish: { kind: "live", at: B_CORR + 29 * MIN }, gaps: [] },
  }
  const sparseInput = makeRealInput(cutoff, sparseQuests, sparseFacts, {
    "sp-b1": "baseline",
    "sp-b2": "baseline",
    "sp-c1": "corrected",
    "sp-c2": "corrected",
  })
  const sparseReport = reliability(sparseInput, { historical: pinnedHistorical })
  const liveMid = sparseReport.real.comparable.byFinish.live.mid
  assert.equal(liveMid.baseline.eligible, 2)
  assert.equal(liveMid.corrected.eligible, 2)
  assert.equal(liveMid.corrected.ratePct, 100)
  assert.ok(liveMid.corrected.uncertainty.lowPct !== null && liveMid.corrected.uncertainty.lowPct < 50, "Sparse n=2 must have wide Wilson uncertainty")
  assert.equal(sparseReport.verdict.liveImprovement, "unproven")
  assert.equal(sparseReport.verdict.sufficient, false)
  assert.equal(sparseReport.verdict.followUp.blockingRelease, false)
  assert.equal(sparseReport.verdict.followUp.remainingNeeded.baseline, SUFFICIENCY_RULE.minComparableBaselinePerBound - 2)
  assert.equal(sparseReport.verdict.followUp.remainingNeeded.corrected, SUFFICIENCY_RULE.minComparableCorrectedPerBound - 2)
}

// 8. Mixed outcomes (hit/overestimation, late overrun, pending, unfinished overdue, stopped, unverified, mismatch, invalid)
{
  const cutoff = B_CORR + 100 * MIN
  const quests = [
    makeQuest("mx-early", 1, B_CORR + 10 * MIN, { ended: B_CORR + 16 * MIN }), // 4 min early (overestimated)
    makeQuest("mx-late", 2, B_CORR + 10 * MIN, { ended: B_CORR + 35 * MIN }), // 15 min late on mid, 5 min late on high
    makeQuest("mx-pend", 3, B_CORR + 10 * MIN, { state: "asking", ended: undefined }),
    makeQuest("mx-open-od", 4, B_CORR + 10 * MIN, { state: "working", ended: undefined }), // open & overdue on both bounds
    makeQuest("mx-stop", 5, B_CORR + 10 * MIN, { state: "stopped", ended: B_CORR + 20 * MIN }),
    makeQuest("mx-unver", 6, B_CORR + 10 * MIN, { state: "delivered", ended: B_CORR + 22 * MIN }),
    makeQuest("mx-mis", 7, B_CORR + 10 * MIN, { state: "delivered", ended: B_CORR + 22 * MIN }),
    makeQuest("mx-inv", 8, B_CORR + 10 * MIN, { state: "delivered", ended: B_CORR + 22 * MIN }),
  ]
  const facts: Evidence["facts"] = {
    "mx-early": { first: { kind: "observed", at: B_CORR + 10 * MIN, midMin: 10, highMin: 20, condition: "none", target: "live" }, finish: { kind: "live", at: B_CORR + 16 * MIN }, gaps: [] },
    "mx-late": { first: { kind: "observed", at: B_CORR + 10 * MIN, midMin: 10, highMin: 20, condition: "none", target: "live" }, finish: { kind: "live", at: B_CORR + 35 * MIN }, gaps: [] },
    "mx-pend": { first: { kind: "observed", at: B_CORR + 10 * MIN, midMin: 10, highMin: 20, condition: "go", target: "live" }, gaps: [] },
    "mx-open-od": { first: { kind: "observed", at: B_CORR + 10 * MIN, midMin: 10, highMin: 20, condition: "none", target: "live" }, gaps: [] },
    "mx-stop": { first: { kind: "observed", at: B_CORR + 10 * MIN, midMin: 10, highMin: 20, condition: "none", target: "live" }, gaps: [] },
    "mx-unver": { first: { kind: "observed", at: B_CORR + 10 * MIN, midMin: 10, highMin: 20, condition: "none", target: "live" }, gaps: [] },
    "mx-mis": { first: { kind: "observed", at: B_CORR + 10 * MIN, midMin: 10, highMin: 20, condition: "none", target: "live" }, finish: { kind: "repository", at: B_CORR + 22 * MIN }, gaps: [] },
    "mx-inv": { first: { kind: "observed", at: B_CORR + 10 * MIN, midMin: 30, highMin: 10, condition: "none", target: "live" }, finish: { kind: "live", at: B_CORR + 22 * MIN }, gaps: [] },
  }
  const versions = Object.fromEntries(quests.map(q => [q.id, "corrected"]))
  const report = reliability(makeRealInput(cutoff, quests, facts, versions), { historical: pinnedHistorical })

  assert.equal(report.real.sampleSizes.byOutcome.completed, 2)
  assert.equal(report.real.sampleSizes.byOutcome.pending, 1)
  assert.equal(report.real.sampleSizes.byOutcome.unfinished, 1)
  assert.equal(report.real.sampleSizes.byOutcome.stopped, 1)
  assert.equal(report.real.sampleSizes.byOutcome.unverified, 1)
  assert.equal(report.real.sampleSizes.byOutcome.mismatch, 1)
  assert.equal(report.real.sampleSizes.byOutcome.invalid, 1)

  assert.equal(report.real.openOverdue.pending, 1)
  assert.equal(report.real.openOverdue.unfinished, 2)
  // Waiting for Go leaves the quest open without starting either deadline.
  const pending = report.real.rows.find(r => r.id === "mx-pend")
  assert.ok(pending?.unfinished && pending.outcome === "pending")
  assert.equal(pending.startAt, null)
  assert.equal(pending.midOverdue, false)
  assert.equal(pending.highOverdue, false)
  assert.equal(report.real.openOverdue.midOverdue, 1)
  assert.equal(report.real.openOverdue.highOverdue, 1)

  const corrMid = report.real.cohorts["corrected"]!.mid
  assert.equal(corrMid.eligible, 2)
  assert.equal(corrMid.hits, 1)
  assert.equal(corrMid.overestimated, 1)
  assert.equal(corrMid.medianOverestimationMs, 4 * MIN)
  assert.equal(corrMid.maxOverestimationMs, 4 * MIN)
  assert.equal(corrMid.worst[0]?.id, "mx-late")
  assert.equal(corrMid.worst[0]?.overrunMs, 15 * MIN)
}

// 9. Cause overlap (disjoint intervals must sum to exact elapsed window with no double counting)
{
  const start = B_CORR + 10 * MIN
  const end = start + 30 * MIN
  const cutoff = end + 10 * MIN
  const events: Happened[] = [
    { what: "posted", at: start },
    { what: "begun", n: 1, at: start },
    { what: "begun", n: 2, at: start + 2 * MIN }, // overlapping parallel work
    { what: "again", n: 2, at: start + 5 * MIN },
    { what: "begun", n: 2, at: start + 5 * MIN }, // retry overlapping with task 1 work
    { what: "done", n: 1, at: start + 10 * MIN },
    { what: "done", n: 2, at: start + 15 * MIN },
    { what: "paused", at: start + 15 * MIN }, // owner pause
    { what: "resumed", at: start + 20 * MIN },
    { what: "judge", at: start + 20 * MIN }, // Angel review during overrun
    { what: "passed", at: start + 25 * MIN },
    { what: "pushing", at: start + 25 * MIN }, // deployment during overrun
    { what: "delivered", at: end },
  ]
  const q = makeQuest("co-1", 1, start, { ended: end }, events)
  const input = makeRealInput(
    cutoff,
    [q],
    {
      "co-1": {
        first: { kind: "observed", at: start, midMin: 15, highMin: 25, condition: "none", target: "live" },
        finish: { kind: "live", at: end },
        gaps: [],
      },
    },
    { "co-1": "corrected" },
  )

  const report = reliability(input, { historical: pinnedHistorical })
  const bucket = report.real.remainingCauses.corrected
  const totalElapsed = bucket.byElapsed.reduce((sum, e) => sum + e.elapsedMs, 0)
  const totalMidOverrun = bucket.byElapsed.reduce((sum, e) => sum + e.midOverrunMs, 0)
  const totalHighOverrun = bucket.byElapsed.reduce((sum, e) => sum + e.highOverrunMs, 0)

  assert.equal(totalElapsed, 30 * MIN, "Disjoint intervals must sum to exact quest elapsed time without double counting")
  assert.equal(totalMidOverrun, 15 * MIN, "Midpoint overrun must equal exact overrun window")
  assert.equal(totalHighOverrun, 5 * MIN, "Upper overrun must equal exact overrun window")
  const byCause = new Map(bucket.byElapsed.map(e => [e.cause, e]))
  assert.equal(byCause.get("work")?.elapsedMs, 10 * MIN)
  assert.equal(byCause.get("retry")?.elapsedMs, 5 * MIN)
  assert.equal(byCause.get("owner")?.elapsedMs, 5 * MIN)
  assert.equal(byCause.get("angel")?.elapsedMs, 5 * MIN)
  assert.equal(byCause.get("deployment")?.elapsedMs, 5 * MIN)
}

// 10. Deterministic historical replay & identity separation from pinned snapshot
{
  const cutoff = B_CORR + 60 * MIN
  // Intentionally reuse a pinned snapshot ID ("p1-q1") in real input to prove they are NEVER joined
  const qReal = makeQuest("p1-q1", 1, B_CORR + 5 * MIN, { ended: B_CORR + 15 * MIN })
  const input = makeRealInput(
    cutoff,
    [qReal],
    {
      "p1-q1": {
        first: { kind: "observed", at: B_CORR + 5 * MIN, midMin: 12, highMin: 24, condition: "none", target: "live" },
        finish: { kind: "live", at: B_CORR + 15 * MIN },
        gaps: [],
      },
    },
    { "p1-q1": "corrected" },
  )

  const r1 = reliability(input, { historical: pinnedHistorical })
  const r2 = reliability(input, { historical: pinnedHistorical })
  assert.equal(JSON.stringify(r1), JSON.stringify(r2), "Repeated pinned runs must be byte-for-byte identical")
  assert.equal(formatReliability(r1), formatReliability(r2), "Formatted text must be deterministic")

  // Historical audit and replay match standalone auditRows/accuracy and pairedReplay exactly
  const expectedAudit = accuracy(auditRows(pinnedHistorical))
  const expectedReplay = pairedReplay(pinnedHistorical)
  assert.deepEqual(r1.historicalAudit.coverage, expectedAudit.coverage)
  assert.deepEqual(r1.historicalAudit.groups, expectedAudit.groups)
  assert.deepEqual(r1.historicalReplay.split, expectedReplay.split)
  assert.deepEqual(r1.historicalReplay.cohorts, expectedReplay.cohorts)
  assert.notEqual(r1.historicalAudit.cutoff, r1.real.cutoff)
  assert.equal(r1.real.rows.length, 1)
  assert.equal(r1.real.rows[0]?.issuedAt, B_CORR + 5 * MIN)
}

// 11. Incremental real refresh (cutoff T1 -> T2)
{
  const t1 = B_CORR + 30 * MIN
  const t2 = B_CORR + 60 * MIN

  const q1Done = makeQuest("inc-1", 1, B_CORR + 2 * MIN, { ended: B_CORR + 12 * MIN })
  const q2OpenAtT1 = makeQuest("inc-2", 2, B_CORR + 5 * MIN, { state: "working", ended: undefined })
  const q2DoneAtT2 = makeQuest("inc-2", 2, B_CORR + 5 * MIN, { state: "delivered", ended: B_CORR + 40 * MIN })
  const q3NewAtT2 = makeQuest("inc-3", 3, B_CORR + 35 * MIN, { state: "delivered", ended: B_CORR + 48 * MIN })

  const f1: { first: PromiseEvidence; finish: Finish; gaps: string[] } = {
    first: { kind: "observed", at: B_CORR + 2 * MIN, midMin: 15, highMin: 25, condition: "none", target: "live" },
    finish: { kind: "live", at: B_CORR + 12 * MIN },
    gaps: [],
  }
  const f2Base: PromiseEvidence = { kind: "observed", at: B_CORR + 5 * MIN, midMin: 10, highMin: 20, condition: "none", target: "live" }

  const rT1 = reliability(
    makeRealInput(
      t1,
      [q1Done, q2OpenAtT1],
      { "inc-1": f1, "inc-2": { first: f2Base, gaps: [] } },
      { "inc-1": "corrected", "inc-2": "corrected" },
    ),
    { historical: pinnedHistorical },
  )
  assert.equal(rT1.real.cohorts["corrected"]?.completed, 1)
  assert.equal(rT1.real.openOverdue.unfinished, 1)
  assert.equal(rT1.real.openOverdue.midOverdue, 1)
  assert.equal(rT1.real.openOverdue.highOverdue, 1)

  const rT2 = reliability(
    makeRealInput(
      t2,
      [q1Done, q2DoneAtT2, q3NewAtT2],
      {
        "inc-1": f1,
        "inc-2": { first: f2Base, finish: { kind: "live", at: B_CORR + 40 * MIN }, gaps: [] },
        "inc-3": {
          first: { kind: "observed", at: B_CORR + 35 * MIN, midMin: 15, highMin: 30, condition: "none", target: "live" },
          finish: { kind: "live", at: B_CORR + 48 * MIN },
          gaps: [],
        },
      },
      { "inc-1": "corrected", "inc-2": "corrected", "inc-3": "corrected" },
    ),
    { historical: pinnedHistorical },
  )
  assert.equal(rT2.real.cohorts["corrected"]?.completed, 3)
  assert.equal(rT2.real.openOverdue.unfinished, 0)
  assert.deepEqual(
    rT2.real.rows.find(r => r.id === "inc-1"),
    rT1.real.rows.find(r => r.id === "inc-1"),
    "Earlier completed observation must remain unchanged on incremental refresh",
  )
  assert.notEqual(rT2.sourceDigest, rT1.sourceDigest)
}

// 12. Cutoff parsing, offline --historical-only, capture error vs zero observations, and text/JSON checks
{
  const now = B_CORR + 100 * MIN
  assert.equal(parseCutoffIso("not-a-date", now).ok, false)
  assert.equal(parseCutoffIso("2026-12-27", now).ok, false)
  assert.equal(parseCutoffIso(new Date(now + 60_000).toISOString(), now).ok, false)
  const validCutoff = parseCutoffIso(new Date(now - 60_000).toISOString(), now)
  assert.equal(validCutoff.ok, true)

  // --historical-only runs offline without calling readReal
  let readRealCalled = false
  const outHist: string[] = []
  const errHist: string[] = []
  const codeHist = await runReliability(["--historical-only", "--json"], {
    now: () => now,
    readHistoricalFn: () => pinnedHistorical,
    readRealFn: async () => {
      readRealCalled = true
      throw new Error("should not be called")
    },
    stdout: line => outHist.push(line),
    stderr: line => errHist.push(line),
  })
  assert.equal(codeHist, 0, errHist.join("\n"))
  assert.equal(readRealCalled, false, "--historical-only must run offline without calling readReal")
  const parsedHist = JSON.parse(outHist.join("\n"))
  assert.equal(parsedHist.mode, "historical-only")
  assert.equal(parsedHist.real.captureStatus, "not-captured-historical-only")
  assert.equal(parsedHist.verdict.liveImprovement, "unproven")
  assert.ok(parsedHist.historicalAudit && parsedHist.historicalReplay && parsedHist.real)

  // Text formatting uses Angel (never judge/judging) and clearly labels all three sections
  const textHist = formatReliability(historicalOnlyReliability(now, { historical: pinnedHistorical }))
  assert.ok(!/\b(?:judge|judging)\b/i.test(textHist), "User-facing text must say Angel, not judge/judging")
  assert.ok(textHist.includes("1. Historical Audit"))
  assert.ok(textHist.includes("2. Historical Chronological Replay"))
  assert.ok(textHist.includes("3. Subsequent Real Deliveries"))
  assert.ok(textHist.includes("not-captured-historical-only"))
  assert.ok(textHist.includes("Live improvement: unproven"))

  // Reject invalid & future --as-of
  const errBad: string[] = []
  assert.equal(await runReliability(["--historical-only", "--as-of", "bad-iso"], { now: () => now, stderr: l => errBad.push(l) }), 2)
  assert.ok(errBad.length > 0)

  const errFuture: string[] = []
  assert.equal(
    await runReliability(["--historical-only", "--as-of", new Date(now + 10_000).toISOString()], {
      now: () => now,
      stderr: l => errFuture.push(l),
    }),
    2,
  )
  assert.ok(errFuture.some(l => /future/i.test(l)))

  // Distinguish capture error from zero observations
  const outErr: string[] = []
  const errCap: string[] = []
  const codeCap = await runReliability([], {
    now: () => now,
    readHistoricalFn: () => pinnedHistorical,
    readRealFn: async () => {
      throw new Error("HTTP 503 store unavailable")
    },
    stdout: l => outErr.push(l),
    stderr: l => errCap.push(l),
  })
  assert.equal(codeCap, 1)
  assert.equal(outErr.length, 0)
  assert.ok(errCap.some(l => /capture error, not zero observations/i.test(l)))

  // Zero observations succeeds with exit 0 and captured status
  const outZero: string[] = []
  const codeZero = await runReliability(["--json"], {
    now: () => now,
    readHistoricalFn: () => pinnedHistorical,
    readRealFn: async c => makeRealInput(c, [], {}, {}),
    stdout: l => outZero.push(l),
    stderr: () => {},
  })
  assert.equal(codeZero, 0)
  const parsedZero = JSON.parse(outZero.join("\n"))
  assert.equal(parsedZero.real.captureStatus, "captured")
  assert.equal(parsedZero.real.sampleSizes.uniqueQuests, 0)
  assert.equal(parsedZero.verdict.liveImprovement, "unproven")

  // Subprocess CLI smoke check for --historical-only offline
  const proc = Bun.spawnSync([process.execPath, cli, "--historical-only", "--json"], {
    env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? "/tmp", ICHOR_URL: "offline:" },
    stdout: "pipe",
    stderr: "pipe",
  })
  assert.equal(proc.exitCode, 0, proc.stderr.toString())
  const cliReport = JSON.parse(proc.stdout.toString())
  assert.equal(cliReport.mode, "historical-only")
  assert.equal(cliReport.real.captureStatus, "not-captured-historical-only")
}

console.log("ETA reliability: boundary assignment, crossing releases, unknown/gap versions, unmatched workloads, deduplication, future perturbation immunity, missing bounds, zero/sparse samples, mixed outcomes, cause overlap, deterministic replay, incremental refresh, and CLI checks passed.")
