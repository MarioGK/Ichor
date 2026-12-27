import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ETA_STEP_MS } from "../../src/eta.ts"
import type { Happened, Quest, Task } from "../../src/types.ts"
import { accuracy } from "../eta-accuracy.ts"
import { readEvidence, type Evidence, type PromiseEvidence } from "../eta-evidence.ts"
import { auditRows } from "../eta-outcomes.ts"
import type { PairedReport } from "../eta-paired.ts"
import { reconstruct } from "../eta-reconstruct.ts"

const MIN = 60_000
const baseAt = 1_800_000_000_000 + ETA_STEP_MS - 1

function posted(n: number, start: number, ...events: Happened[]): Quest {
  return {
    id: `p1-q${n}`,
    n,
    project: "p1",
    title: "",
    goal: "",
    at: start,
    state: "posted",
    round: 1,
    events: [{ what: "posted", at: start }, ...events],
  }
}

function deliveredQuest(n: number, start: number, durationMin: number, extra: Happened[] = []): Quest {
  const ended = start + durationMin * MIN
  return {
    ...posted(
      n,
      start,
      { what: "leader", at: start },
      { what: "planned", at: start + 2 * MIN },
      ...extra,
      { what: "judge", at: ended - 3 * MIN },
      { what: "passed", at: ended - MIN },
      { what: "pushing", at: ended - MIN },
      { what: "delivered", at: ended },
    ),
    state: "delivered",
    ready: start + 2 * MIN,
    pushed: ended - MIN,
    ended,
  }
}

// 1. reconstruct options: estimationVersion + at (evaluates only supplied instant) + leakage immunity
{
  const prior = Array.from({ length: 5 }, (_, i) => {
    const start = baseAt - (6 - i) * 60 * MIN
    return deliveredQuest(i + 1, start, 20)
  })
  const qAt = baseAt
  const qEnd = baseAt + 30 * MIN
  const q = posted(
    10,
    qAt,
    { what: "leader", at: qAt + MIN },
    { what: "planned", at: qAt + 3 * MIN },
    { what: "judge", at: qAt + 20 * MIN },
    { what: "delivered", at: qEnd },
  )
  const qDone: Quest = { ...q, state: "delivered", ended: qEnd }

  const defPred = reconstruct(qDone, prior, [], qEnd)
  const basePred = reconstruct(qDone, prior, [], qEnd, { estimationVersion: "baseline" })
  assert.deepEqual(basePred, defPred, "Default reconstruct must match explicit baseline")
  assert.ok(basePred && basePred.at === qAt && basePred.midMin !== undefined && basePred.highMin !== undefined)

  // Evaluating at exact first eligible instant returns identical baseline prediction.
  assert.deepEqual(
    reconstruct(qDone, prior, [], qEnd, { estimationVersion: "baseline", at: qAt }),
    basePred,
  )

  // Evaluating at a later instant evaluates ONLY that instant (judge stage -> upper-only).
  const atJudge = qAt + 20 * MIN
  const judgePred = reconstruct(qDone, prior, [], qEnd, { estimationVersion: "baseline", at: atJudge })
  assert.ok(judgePred, "Expected upper-only prediction at judge instant")
  assert.equal(judgePred.at, atJudge)
  assert.equal(judgePred.midMin, undefined)
  assert.ok(judgePred.highMin !== undefined && judgePred.highMin > 0)

  // Evaluating before warm-up or before promotion returns undefined (does not scan later moments).
  const promotedAt = qAt + 10 * MIN
  const promoted = posted(11, qAt, { what: "large", at: promotedAt })
  assert.equal(reconstruct(promoted, prior, [], qEnd, { estimationVersion: "baseline", at: qAt }), undefined)
  assert.equal(reconstruct(promoted, prior, [], qEnd, { estimationVersion: "baseline", at: promotedAt })?.at, promotedAt)
  assert.equal(reconstruct(qDone, prior, [], qEnd, { estimationVersion: "baseline", at: qAt - 1 }), undefined)
  assert.equal(reconstruct(qDone, prior, [], qEnd, { estimationVersion: "baseline", at: qEnd }), undefined)
  assert.equal(reconstruct(qDone, prior, [], qAt + MIN, { estimationVersion: "baseline", at: qAt + 2 * MIN }), undefined)

  // Leakage test: perturbing future quests, future events, final task graphs, future plans,
  // later retries, provider/server facts, and peer futures MUST NOT change earlier predictions.
  const openPeer = posted(12, qAt - 5 * MIN, { what: "leader", at: qAt - 4 * MIN })
  const baseAtQ = reconstruct(q, [...prior, openPeer], [], qEnd, { estimationVersion: "baseline", at: qAt })
  const corrAtQ = reconstruct(q, [...prior, openPeer], [], qEnd, { estimationVersion: "corrected", at: qAt })
  assert.ok(baseAtQ && corrAtQ)

  const perturbedQ: Quest = {
    ...qDone,
    round: 4,
    anyway: true,
    after: [99],
    behind: [99],
    files: ["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8"],
    plan: { summary: "", risks: [], assumed: [], tests: [], hard: 5 },
    leader: { server: "s9", thread: "", link: "", model: "provider/future-model", started: qAt + MIN, ended: qAt + 3 * MIN },
    judge: { server: "s9", thread: "", link: "", model: "provider/future-model", started: qAt + 20 * MIN, ended: qAt + 28 * MIN },
    events: [
      ...(q.events ?? []),
      { what: "again", n: 1, at: qAt + 8 * MIN, cause: "fault" },
      { what: "back", n: 1, at: qAt + 12 * MIN, cause: "merge" },
      { what: "again", n: 2, at: qAt + 15 * MIN, cause: "limit" },
    ],
  }
  const perturbedPeer: Quest = {
    ...openPeer,
    state: "delivered",
    ended: qAt + 50 * MIN,
    files: ["f1", "f2", "f3"],
    plan: { summary: "", risks: [], assumed: [], tests: [], hard: 5 },
    events: [
      ...(openPeer.events ?? []),
      { what: "planned", at: qAt + 2 * MIN },
      { what: "again", n: 1, at: qAt + 10 * MIN, cause: "fault" },
      { what: "delivered", at: qAt + 50 * MIN },
    ],
  }
  const futureQuest = deliveredQuest(13, qAt + 5 * MIN, 240)
  const leakedTasks: Task[] = [
    {
      id: `${q.id}-t1`,
      n: 1,
      quest: q.id,
      title: "",
      brief: "",
      state: "done",
      tries: 5,
      after: [],
      files: ["f1", "f2", "f3"],
      run: { server: "s9", thread: "", link: "", model: "provider/future", started: qAt + 4 * MIN, ended: qAt + 18 * MIN },
    },
    {
      id: `${futureQuest.id}-t1`,
      n: 1,
      quest: futureQuest.id,
      title: "",
      brief: "",
      state: "done",
      tries: 3,
      after: [],
      run: { server: "s9", thread: "", link: "", model: "provider/future", started: qAt + 10 * MIN, ended: qAt + 200 * MIN },
    },
  ]

  assert.deepEqual(
    reconstruct(perturbedQ, [...prior, perturbedPeer, futureQuest], leakedTasks, qAt + 300 * MIN, { estimationVersion: "baseline", at: qAt }),
    baseAtQ,
    "Future data perturbed baseline prediction",
  )
  assert.deepEqual(
    reconstruct(perturbedQ, [...prior, perturbedPeer, futureQuest], leakedTasks, qAt + 300 * MIN, { estimationVersion: "corrected", at: qAt }),
    corrAtQ,
    "Future data perturbed corrected prediction",
  )
}

// Run the fixed-time regression on the pre-replay checkout before loading the new module.
const { formatPaired, pairedReplay } = await import("../eta-paired.ts")

// 2. Deterministic verified fixture: exact paired metrics, overestimation, worst misses, paired deltas,
//    paired exclusions, upper-only cases, censored rows, and cohort separation.
{
  const train = Array.from({ length: 5 }, (_, i) => deliveredQuest(i + 1, baseAt + i * 30 * MIN, 20))
  const splitAt = train[4]!.ended! // 5th delivered quest ends here
  const hStart = splitAt + 10 * MIN

  // Holdout quests (all posted strictly after splitAt):
  // q6: verified live, both mid & high present (baseline late, corrected hits -> exact delta)
  // q7: verified live, both mid & high present (baseline overestimates, corrected tighter -> overestimation check)
  // q8: verified repository, upper-only for both (excluded from mid, included in high)
  // q9: verified live, asymmetric mid (baseline has mid, corrected upper-only -> excluded from mid, included in high)
  // q10: verified live, missing corrected prediction (paired exclusion from both bounds)
  // q11: unfinished / censored row (excluded from completed, counted in censored + overdue)
  // q12: stopped quest (excluded)
  // q13: reconstructed unverified delivered quest (goes to exploratoryProxy, NOT observedVerified)
  const q6 = deliveredQuest(6, hStart, 25)
  const q7 = deliveredQuest(7, hStart + 40 * MIN, 10)
  const q8 = deliveredQuest(8, hStart + 80 * MIN, 18)
  const q9 = deliveredQuest(9, hStart + 120 * MIN, 22)
  const q10 = deliveredQuest(10, hStart + 160 * MIN, 15)
  const q11 = posted(11, hStart + 200 * MIN, { what: "leader", at: hStart + 200 * MIN })
  const q12: Quest = { ...posted(12, hStart + 210 * MIN), state: "stopped", ended: hStart + 215 * MIN }
  const q13 = deliveredQuest(13, hStart + 220 * MIN, 20)
  const cutoff = hStart + 260 * MIN

  const evidence: Evidence = {
    source: "verified-fixture",
    cutoff,
    gaps: [],
    quests: [...train, q6, q7, q8, q9, q10, q11, q12, q13],
    tasks: [],
    repairs: [
      { cause: "capacity", n: 17 },
      { cause: "retry", n: 19 },
      { cause: "deployment", n: 47 },
    ],
    facts: {
      [q6.id]: {
        first: { kind: "observed", at: q6.at, midMin: 15, highMin: 20, condition: "none", target: "live" },
        finish: { kind: "live", at: q6.ended! },
        gaps: [],
      },
      [q7.id]: {
        first: { kind: "observed", at: q7.at, midMin: 20, highMin: 25, condition: "none", target: "live" },
        finish: { kind: "live", at: q7.ended! },
        gaps: [],
      },
      [q8.id]: {
        first: { kind: "observed", at: q8.at, highMin: 20, condition: "none", target: "done" },
        finish: { kind: "repository", at: q8.ended! },
        gaps: [],
      },
      [q9.id]: {
        first: { kind: "observed", at: q9.at, midMin: 20, highMin: 25, condition: "none", target: "live" },
        finish: { kind: "live", at: q9.ended! },
        gaps: [],
      },
      [q10.id]: {
        first: { kind: "observed", at: q10.at, midMin: 15, highMin: 20, condition: "none", target: "live" },
        finish: { kind: "live", at: q10.ended! },
        gaps: [],
      },
      [q11.id]: {
        first: { kind: "observed", at: q11.at, midMin: 15, highMin: 25, condition: "none", target: "live" },
        gaps: [],
      },
      [q12.id]: { gaps: [] },
      [q13.id]: { gaps: ["Original display unavailable", "Delivery type unverified"] },
    },
  }

  // Deterministic reconstructFn to prove every paired metric, exclusion, and delta exactly.
  const stubTable: Record<string, { baseline?: PromiseEvidence; corrected?: PromiseEvidence }> = {
    [q6.id]: {
      baseline: { kind: "reconstructed", at: q6.at, midMin: 15, highMin: 20, condition: "none", target: "unknown" },
      corrected: { kind: "reconstructed", at: q6.at, midMin: 25, highMin: 30, condition: "none", target: "unknown" },
    },
    [q7.id]: {
      baseline: { kind: "reconstructed", at: q7.at, midMin: 20, highMin: 25, condition: "none", target: "unknown" },
      corrected: { kind: "reconstructed", at: q7.at, midMin: 14, highMin: 18, condition: "none", target: "unknown" },
    },
    [q8.id]: {
      baseline: { kind: "reconstructed", at: q8.at, highMin: 15, condition: "none", target: "unknown" },
      corrected: { kind: "reconstructed", at: q8.at, highMin: 20, condition: "none", target: "unknown" },
    },
    [q9.id]: {
      baseline: { kind: "reconstructed", at: q9.at, midMin: 20, highMin: 24, condition: "none", target: "unknown" },
      corrected: { kind: "reconstructed", at: q9.at, highMin: 25, condition: "none", target: "unknown" },
    },
    [q10.id]: {
      baseline: { kind: "reconstructed", at: q10.at, midMin: 15, highMin: 20, condition: "none", target: "unknown" },
      corrected: undefined,
    },
    [q11.id]: {
      baseline: { kind: "reconstructed", at: q11.at, midMin: 15, highMin: 25, condition: "none", target: "unknown" },
      corrected: { kind: "reconstructed", at: q11.at, midMin: 70, highMin: 90, condition: "none", target: "unknown" },
    },
    [q13.id]: {
      baseline: { kind: "reconstructed", at: q13.at, midMin: 15, highMin: 18, condition: "none", target: "unknown" },
      corrected: { kind: "reconstructed", at: q13.at, midMin: 20, highMin: 24, condition: "none", target: "unknown" },
    },
  }

  const report = pairedReplay(evidence, {
    splitAt,
    reconstructFn: (q, _qs, _ts, _c, opts) => {
      const entry = stubTable[q.id]
      if (!entry) return undefined
      const pred = opts?.estimationVersion === "corrected" ? entry.corrected : entry.baseline
      if (!pred) return undefined
      if (opts?.at !== undefined && pred.at !== opts.at) return undefined
      return pred
    },
  })

  // Split verification
  assert.equal(report.split.splitAt, splitAt)
  assert.equal(report.split.fitQuests, 5)
  assert.equal(report.split.holdoutQuests, 8)
  assert.deepEqual(report.split.holdoutIds, [q6.id, q7.id, q8.id, q9.id, q10.id, q11.id, q12.id, q13.id])

  // Observed verified cohort: q6, q7, q8, q9, q10 (q11 censored, q12 stopped, q13 exploratoryProxy)
  const obs = report.cohorts.observedVerified
  assert.deepEqual(obs.ids, [q6.id, q7.id, q8.id, q9.id, q10.id])
  assert.equal(obs.sampleSize, 5)

  // Midpoint: only q6 and q7 are paired-eligible (q8 upper-only, q9 missing-corrected-mid, q10 missing-corrected)
  assert.deepEqual(obs.mid.ids, [q6.id, q7.id])
  assert.deepEqual(obs.mid.baseline.ids, obs.mid.corrected.ids)
  assert.deepEqual(obs.mid.baseline.issuedAtById, obs.mid.corrected.issuedAtById)
  assert.equal(obs.mid.exclusions["missing-both-mid"], 1)
  assert.equal(obs.mid.exclusions["missing-corrected-mid"], 1)
  assert.equal(obs.mid.exclusions["missing-corrected"], 1)

  // q6: actual 25m; base mid 15m -> err +10m; corr mid 25m -> err 0m
  // q7: actual 10m; base mid 20m -> err -10m (overest 10m); corr mid 14m -> err -4m (overest 4m)
  assert.equal(obs.mid.baseline.hits, 1)
  assert.equal(obs.mid.baseline.coveragePct, 50)
  assert.equal(obs.mid.baseline.medianSignedMs, 0)
  assert.equal(obs.mid.baseline.medianAbsoluteMs, 10 * MIN)
  assert.equal(obs.mid.baseline.overestimated, 1)
  assert.equal(obs.mid.baseline.overestimationPct, 50)
  assert.equal(obs.mid.baseline.medianOverestimationMs, 10 * MIN)
  assert.deepEqual(obs.mid.baseline.worst, [{ id: q6.id, overrunMs: 10 * MIN }])

  assert.equal(obs.mid.corrected.hits, 2)
  assert.equal(obs.mid.corrected.coveragePct, 100)
  assert.equal(obs.mid.corrected.medianSignedMs, -2 * MIN)
  assert.equal(obs.mid.corrected.medianAbsoluteMs, 2 * MIN)
  assert.equal(obs.mid.corrected.overestimated, 1)
  assert.equal(obs.mid.corrected.overestimationPct, 50)
  assert.equal(obs.mid.corrected.medianOverestimationMs, 4 * MIN)
  assert.deepEqual(obs.mid.corrected.worst, [])

  assert.equal(obs.mid.delta.hitsDelta, 1)
  assert.equal(obs.mid.delta.coveragePctDelta, 50)
  assert.equal(obs.mid.delta.medianAbsoluteMsDelta, -8 * MIN)
  assert.equal(obs.mid.delta.medianOverestimationMsDelta, -6 * MIN)
  assert.equal(obs.mid.delta.worstMissMsDelta, -10 * MIN)
  assert.equal(obs.mid.delta.improvedAbsCount, 2)
  assert.equal(obs.mid.delta.worsenedAbsCount, 0)

  // Upper bound: q6, q7, q8, q9 are paired-eligible (q10 missing-corrected)
  assert.deepEqual(obs.high.ids, [q6.id, q7.id, q8.id, q9.id])
  assert.deepEqual(obs.high.baseline.ids, obs.high.corrected.ids)
  assert.deepEqual(obs.high.baseline.issuedAtById, obs.high.corrected.issuedAtById)
  // q6: 25-20=+5m vs 25-30=-5m; q7: 10-25=-15m vs 10-18=-8m; q8: 18-15=+3m vs 18-20=-2m; q9: 22-24=-2m vs 22-25=-3m
  assert.equal(obs.high.baseline.hits, 2)
  assert.equal(obs.high.baseline.coveragePct, 50)
  assert.deepEqual(obs.high.baseline.worst, [
    { id: q6.id, overrunMs: 5 * MIN },
    { id: q8.id, overrunMs: 3 * MIN },
  ])
  assert.equal(obs.high.corrected.hits, 4)
  assert.equal(obs.high.corrected.coveragePct, 100)
  assert.deepEqual(obs.high.corrected.worst, [])
  assert.equal(obs.high.delta.hitsDelta, 2)
  assert.equal(obs.high.delta.coveragePctDelta, 50)

  // Finish-kind breakdown inside observedVerified keeps live and repository separate.
  assert.deepEqual(obs.byFinish.live.ids, [q6.id, q7.id, q9.id, q10.id])
  assert.deepEqual(obs.byFinish.repository.ids, [q8.id])
  assert.equal(obs.byFinish.report.sampleSize, 0)
  assert.equal(obs.byFinish.report.mid.baseline.coveragePct, null)

  // Censored (unfinished) row q11: posted at hStart+200m, cutoff hStart+260m (60m elapsed).
  // Baseline mid 15m & high 25m are BOTH overdue; corrected mid 70m & high 90m are NOT overdue.
  assert.equal(report.holdoutSummary.censored.total, 1)
  assert.equal(report.holdoutSummary.censored.baselineMidOverdue, 1)
  assert.equal(report.holdoutSummary.censored.baselineHighOverdue, 1)
  assert.equal(report.holdoutSummary.censored.correctedMidOverdue, 0)
  assert.equal(report.holdoutSummary.censored.correctedHighOverdue, 0)

  // Exploratory proxy cohort: only q13 (unverified delivery marker), auditEligibility unchanged!
  const exp = report.cohorts.exploratoryProxy
  assert.equal(exp.changesAuditEligibility, false)
  assert.deepEqual(exp.ids, [q13.id])
  assert.equal(exp.mid.eligible, 1)
  assert.equal(exp.high.eligible, 1)
  const q13Row = report.rows.find(r => r.id === q13.id)!
  assert.equal(q13Row.auditOutcome, "unverified")

  // Synthetic control cohort is empty on a non-synthetic run.
  const synEmpty = report.cohorts.syntheticControl
  assert.equal(synEmpty.sampleSize, 0)
  assert.equal(synEmpty.mid.eligible, 0)
  assert.equal(synEmpty.mid.baseline.coveragePct, null)
  assert.equal(synEmpty.mid.delta.coveragePctDelta, null)

  // Synthetic control run isolates results into syntheticControl and leaves observedVerified & exploratoryProxy empty.
  const synReport = pairedReplay(evidence, { splitAt, syntheticControl: true })
  assert.equal(synReport.cohorts.observedVerified.sampleSize, 0)
  assert.equal(synReport.cohorts.exploratoryProxy.sampleSize, 0)
  assert.ok(synReport.cohorts.syntheticControl.sampleSize > 0)
}

// 3. Committed Q52 snapshot: baseline parity, zero verified eligible completions, exploratory holdout,
//    and cause evidence table linking Q17, Q19, Q47.
{
  const data = readEvidence()
  const audit = auditRows(data)
  const acc = accuracy(audit)
  assert.equal(acc.coverage.total, 64)
  assert.equal(acc.coverage.evidence.observed, 0)
  assert.equal(acc.coverage.outcomes.completed, 0)

  const report = pairedReplay(data)
  assert.equal(report.baselineParity.ok, true, `Baseline parity failed: ${report.baselineParity.mismatches.join("; ")}`)
  assert.equal(report.baselineParity.auditTotal, 64)
  assert.equal(report.baselineParity.auditEligibleCompleted, 0)
  assert.ok(report.baselineParity.holdoutChecked > 0)

  // Q52 has zero verified eligible completions -> unavailable metrics, never fabricated hit rate.
  const obs = report.cohorts.observedVerified
  assert.equal(obs.sampleSize, 0)
  assert.equal(obs.mid.eligible, 0)
  assert.equal(obs.high.eligible, 0)
  assert.equal(obs.mid.baseline.coveragePct, null)
  assert.equal(obs.mid.corrected.coveragePct, null)
  assert.equal(obs.mid.delta.coveragePctDelta, null)
  assert.equal(obs.high.baseline.coveragePct, null)
  assert.equal(obs.high.corrected.coveragePct, null)
  assert.equal(obs.high.delta.coveragePctDelta, null)

  // Exploratory holdout uses historical recorded delivery markers without changing audit eligibility.
  const exp = report.cohorts.exploratoryProxy
  assert.equal(exp.changesAuditEligibility, false)
  assert.ok(exp.sampleSize > 0, "Expected exploratory holdout rows from historical recorded delivery markers")
  assert.deepEqual(exp.mid.baseline.ids, exp.mid.corrected.ids)
  assert.deepEqual(exp.mid.baseline.issuedAtById, exp.mid.corrected.issuedAtById)
  assert.deepEqual(exp.high.baseline.ids, exp.high.corrected.ids)
  assert.deepEqual(exp.high.baseline.issuedAtById, exp.high.corrected.issuedAtById)
  for (const id of exp.ids) {
    const row = report.rows.find(r => r.id === id)!
    assert.equal(row.auditOutcome, "unverified", "Exploratory proxy must not alter audit eligibility")
  }

  // Synthetic control cohort is empty on committed snapshot.
  assert.equal(report.cohorts.syntheticControl.sampleSize, 0)

  // Cause evidence table links Q17, Q19, Q47 and distinguishes unsupported causes and outstanding repairs.
  const byCause = new Map(report.causeEvidence.map(r => [r.cause, r]))
  assert.deepEqual(byCause.get("capacity")?.repairs, [17])
  assert.equal(byCause.get("capacity")?.supportStatus, "verified-repair")
  assert.deepEqual(byCause.get("retry")?.repairs, [19])
  assert.equal(byCause.get("retry")?.supportStatus, "verified-repair")
  assert.deepEqual(byCause.get("deployment")?.repairs, [47])
  assert.equal(byCause.get("deployment")?.supportStatus, "verified-repair")
  assert.equal(byCause.get("unknown")?.supportStatus, "unsupported-cause")
  assert.equal(byCause.get("owner")?.supportStatus, "unsupported-cause")
  assert.equal(byCause.get("work")?.supportStatus, "unsupported-cause")
  assert.equal(byCause.get("dependency")?.supportStatus, "outstanding-repair")
  assert.equal(byCause.get("angel")?.supportStatus, "outstanding-repair")
  assert.equal(byCause.get("check")?.supportStatus, "outstanding-repair")

  const text = formatPaired(report)
  assert(!/judge|judging/i.test(text), "Human output must say Angel, never judge/judging")
  assert(text.includes("unavailable"), "Empty verified cohort must report unavailable metrics")
  assert(text.includes("Q17") && text.includes("Q19") && text.includes("Q47"))
}

// 4. CLI end-to-end check: bun deploy/eta-paired.ts [--json] + safe error handling
{
  const cli = join(import.meta.dir, "..", "eta-paired.ts")
  const home = mkdtempSync(join(tmpdir(), "ichor-paired-"))
  const secret = "paired-private-sentinel"
  const unsafe = join(home, secret)

  function run(args: string[]) {
    const res = Bun.spawnSync([process.execPath, cli, ...args], {
      env: { PATH: process.env.PATH!, HOME: home, ICHOR_URL: "offline:" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const out = res.stdout.toString()
    const err = res.stderr.toString()
    assert(!out.includes(secret) && !err.includes(secret), "CLI disclosed private content")
    return { out, err, code: res.exitCode }
  }

  try {
    const json1 = run(["--json"])
    assert.equal(json1.code, 0, json1.err)
    const json2 = run(["--json"])
    assert.equal(json2.code, 0, json2.err)
    assert.equal(json1.out, json2.out, "Paired replay JSON must be reproducible")
    const parsed = JSON.parse(json1.out) as PairedReport
    assert.equal(parsed.baselineParity.ok, true)
    assert.equal(parsed.cohorts.observedVerified.sampleSize, 0)

    const human = run([])
    assert.equal(human.code, 0, human.err)
    assert(!/judge|judging/i.test(human.out))
    assert(human.out.includes("Paired first-ETA chronological replay"))
    assert(human.out.includes("observed-verified"))
    assert(human.out.includes("exploratory-proxy"))
    assert(human.out.includes("synthetic-control"))

    writeFileSync(unsafe, "{" + secret)
    for (const bad of [["--bogus"], ["--json", "--json"], ["--file"], ["--file", unsafe]]) {
      const res = run(bad)
      assert(res.code !== null && res.code > 0 && res.err.length > 0, `Expected failure for ${bad.join(" ")}`)
      assert.equal(res.out, "")
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

console.log("Paired first-ETA chronological replay: reconstruct options, leakage, verified fixtures, exclusions, parity and CLI passed")
