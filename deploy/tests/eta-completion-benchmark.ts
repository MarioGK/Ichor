/**
 * Short automatic regression for the paired delivery completion benchmark.
 * Verifies alternating execution order, identical seeds, neutral and worse difference reporting,
 * separation of simulated time from real wall time, equal starts / delivery gate enforcement,
 * historical vs new-change labeling, and integration with `deploy/tests/eta-retry-fixture.ts`.
 */
import assert from "node:assert/strict"
import {
  formatBenchmarkReport,
  runBenchmark,
  runPairedFixture,
  type Mode,
  type RetryWorkloadResult,
} from "../eta-completion-benchmark.ts"

// 1. Verify alternating order, identical seeds, and honest reporting of neutral and worse results.
const calls: Array<{ mode: Mode; seed: number }> = []
const mixedStub = async (mode: Mode, seed: number): Promise<RetryWorkloadResult> => {
  calls.push({ mode, seed })
  const base = 10_000 + (seed % 500)
  // Rep 0: neutral (0ms); Rep 1: worse (+400ms); Rep 2: faster (-250ms).
  const idx = Math.floor((calls.length - 1) / 2)
  const delta = idx === 0 ? 0 : idx === 1 ? 400 : -250
  const completionMs = mode === "baseline" ? base : base + delta
  const idleMs = mode === "baseline" ? 1_000 : 1_000 + Math.max(0, delta)
  return { completionMs, idleMs, starts: 3, delivered: true }
}

const mixedReport = await runPairedFixture(mixedStub, 3, 0)
assert.equal(calls.length, 6)
// Rep 0: baseline-first, identical seed
assert.equal(calls[0]!.mode, "baseline")
assert.equal(calls[1]!.mode, "corrected")
assert.equal(calls[0]!.seed, calls[1]!.seed)
// Rep 1: corrected-first, identical seed
assert.equal(calls[2]!.mode, "corrected")
assert.equal(calls[3]!.mode, "baseline")
assert.equal(calls[2]!.seed, calls[3]!.seed)
// Rep 2: baseline-first, identical seed
assert.equal(calls[4]!.mode, "baseline")
assert.equal(calls[5]!.mode, "corrected")
assert.equal(calls[4]!.seed, calls[5]!.seed)

// Signed differences preserve neutral (0) and worse (+400) as well as faster (-250).
assert.equal(mixedReport.pairs[0]!.diffCompletionMs, 0)
assert.equal(mixedReport.pairs[1]!.diffCompletionMs, 400)
assert.equal(mixedReport.pairs[2]!.diffCompletionMs, -250)
assert.equal(mixedReport.diffCompletionMs.median, 0)
assert.equal(mixedReport.diffCompletionMs.min, -250)
assert.equal(mixedReport.diffCompletionMs.max, 400)
assert.equal(mixedReport.outcome, "neutral")
assert.equal(mixedReport.neutral, false)

// 2. Verify completion gate and equal-starts invariants reject invalid runs.
await assert.rejects(
  () =>
    runPairedFixture(
      async mode => ({ completionMs: 5_000, idleMs: 500, starts: 2, delivered: mode === "baseline" }),
      1,
    ),
  /delivery obligations/,
)

await assert.rejects(
  () =>
    runPairedFixture(
      async mode => ({ completionMs: 5_000, idleMs: 500, starts: mode === "baseline" ? 2 : 3, delivered: true }),
      1,
    ),
  /starts changed/,
)

// 3. Verify real `deploy/tests/eta-retry-fixture.ts` integration + simulated delivery workloads.
const report = await runBenchmark({ fixtureRepetitions: 2, simulatedRepetitions: 5 })
assert.equal(report.simulatedOnly, true)
assert.equal(report.workloads.length, 4)

const byId = new Map(report.workloads.map(w => [w.id, w]))
const fixture = byId.get("eligible-retry-fixture")
const q19 = byId.get("historical-q19-eligible-retry")
const q17 = byId.get("historical-q17-contention")
const control = byId.get("control-protected-wait")
assert.ok(fixture && q19 && q17 && control, "All four required workloads must be present")

assert.equal(fixture.category, "new-change")
assert.equal(fixture.pairs[0]!.order, "baseline-first")
assert.equal(fixture.pairs[1]!.order, "corrected-first")
assert.equal(fixture.baselineDelivered, fixture.repetitions)
assert.equal(fixture.correctedDelivered, fixture.repetitions)
assert.equal(fixture.diffStarts.min, 0)
assert.equal(fixture.diffStarts.max, 0)

assert.equal(q19.category, "historical-existing-repair")
assert.equal(q19.repairRef, "Q19 (d3995b84e)")
assert.ok(q19.diffCompletionMs.median < 0, "Historical Q19 lookup retry should finish faster than 315s legacy hold")
assert.ok(q19.diffIdleMs.median < 0, "Historical Q19 lookup retry should reduce idle time")

assert.equal(q17.category, "historical-existing-repair")
assert.equal(q17.repairRef, "Q17 (eeda56728)")
assert.ok(q17.fairness && q17.fairness.diffFirstBuilderDelayMs < 0, "Historical Q17 should improve first-builder fairness")

assert.equal(control.category, "protected-wait-control")
assert.equal(control.neutral, true)
assert.equal(control.diffCompletionMs.min, 0)
assert.equal(control.diffCompletionMs.max, 0)
assert.equal(control.diffIdleMs.min, 0)
assert.equal(control.diffIdleMs.max, 0)

// 4. Verify formatted report separates simulated time from wall time and distinguishes labels.
const text = formatBenchmarkReport(report)
assert.match(text, /\[NEW CHANGE: deploy\/tests\/eta-retry-fixture\.ts\]/)
assert.match(text, /\[HISTORICAL EXISTING REPAIR: Q19 \(d3995b84e\)\]/)
assert.match(text, /\[HISTORICAL EXISTING REPAIR: Q17 \(eeda56728\)\]/)
assert.match(text, /\[CONTROL: protected-wait\]/)
assert.match(text, /\[SIMULATED\]/)
assert.match(text, /\[WALL\]/)
assert.match(text, /no live provider or deployment performance claim is inferred/)

console.log("PASS eta-completion-benchmark regression (alternating order, invariants, fixture integration, historical labels)")
