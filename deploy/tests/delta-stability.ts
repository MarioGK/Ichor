/** Deterministic tests for deploy/delta-stability.ts covering overlapping windows, missing coverage, duplicate completions, malformed timestamps and comparable before/after CLI runs. */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const cliPath = resolve(import.meta.dir, "..", "delta-stability.ts")
assert.ok(existsSync(cliPath), "Delta needs a CLI to compare before and after stability observations")
const {
  classifyCause,
  compareSummaries,
  formatComparison,
  formatDuration,
  parseJsonl,
  summarizeRecords,
} = await import("../delta-stability.ts")

const jsonl = (rows: Record<string, unknown>[]) => rows.map(r => JSON.stringify(r)).join("\n") + "\n"

// 1. Overlapping coverage, overlapping disconnects, overlapping heartbeat gaps, and cause separation without hiding totals.
{
  const records = parseJsonl(jsonl([
    { kind: "coverage", start: "2026-05-01T00:00:00Z", end: "2026-05-01T02:00:00Z" },
    { kind: "coverage", start: "2026-05-01T01:00:00Z", end: "2026-05-01T03:00:00Z" },
    // Overlapping genuine disconnects -> single 15m outage [00:10, 00:25]
    { kind: "disconnect", start: "2026-05-01T00:10:00Z", end: "2026-05-01T00:20:00Z", cause: "network-timeout" },
    { kind: "disconnect", start: "2026-05-01T00:15:00Z", end: "2026-05-01T00:25:00Z" },
    // Overlapping deployment [01:00, 01:02] and genuine [01:01, 01:05] -> total union is 5m [01:00, 01:05]
    { kind: "disconnect", start: "2026-05-01T01:00:00Z", end: "2026-05-01T01:02:00Z", cause: "deployment" },
    { kind: "disconnect", start: "2026-05-01T01:01:00Z", end: "2026-05-01T01:05:00Z", cause: "socket-reset" },
    // Overlapping heartbeat gaps -> unioned 70s gap [02:00:00, 02:01:10]
    { kind: "heartbeat-gap", start: "2026-05-01T02:00:00Z", end: "2026-05-01T02:00:40Z" },
    { kind: "heartbeat-gap", start: "2026-05-01T02:00:30Z", end: "2026-05-01T02:01:10Z" },
  ]))
  const summary = summarizeRecords(records, "overlap")

  assert.equal(summary.observedMs, 3 * 3_600_000)
  assert.equal(summary.observedHours, 3)
  assert.equal(summary.missingCoverageMs, 0)
  assert.equal(summary.hasMissingCoverage, false)
  assert.equal(summary.outsideCoverageRecords, 0)

  // Total outages: 15m and 5m -> downtime 20m, median 10m, max 15m
  assert.equal(summary.total.outageCount, 2)
  assert.equal(summary.total.downtimeMs, 20 * 60_000)
  assert.equal(summary.total.medianOutageMs, 10 * 60_000)
  assert.equal(summary.total.maxOutageMs, 15 * 60_000)
  assert.equal(summary.total.disconnectsPerObservedHour, 2 / 3)

  // Genuine outages: 15m and 4m -> downtime 19m, median 9.5m, max 15m
  assert.equal(summary.genuine.outageCount, 2)
  assert.equal(summary.genuine.downtimeMs, 19 * 60_000)
  assert.equal(summary.genuine.medianOutageMs, 9.5 * 60_000)
  assert.equal(summary.genuine.maxOutageMs, 15 * 60_000)

  // Deployment outages: 2m -> downtime 2m, median 2m, max 2m
  assert.equal(summary.deployment.outageCount, 1)
  assert.equal(summary.deployment.downtimeMs, 2 * 60_000)
  assert.equal(summary.deployment.medianOutageMs, 2 * 60_000)
  assert.equal(summary.deployment.maxOutageMs, 2 * 60_000)

  // Heartbeat gap unioned to 70s
  assert.equal(summary.maxHeartbeatGapMs, 70_000)

  // Cause classifier checks
  assert.equal(classifyCause("deployment"), "deployment")
  assert.equal(classifyCause("planned-release"), "deployment")
  assert.equal(classifyCause("rollout"), "deployment")
  assert.equal(classifyCause(undefined), "genuine")
  assert.equal(classifyCause("network"), "genuine")
}

// 2. Missing coverage: clipped outages, excluded unobserved gap, and never treating missing coverage as uptime.
{
  const records = parseJsonl(jsonl([
    { kind: "coverage", start: "2026-05-01T00:00:00Z", end: "2026-05-01T01:00:00Z" },
    { kind: "coverage", start: "2026-05-01T02:00:00Z", end: "2026-05-01T03:00:00Z" },
    // Spans across the unobserved hour [01:00, 02:00]: only 10m before + 10m after are observed
    { kind: "disconnect", start: "2026-05-01T00:50:00Z", end: "2026-05-01T02:10:00Z", cause: "drop" },
    // Entirely outside coverage -> must not appear as observed heartbeat gap
    { kind: "heartbeat-gap", start: "2026-05-01T01:15:00Z", end: "2026-05-01T01:17:00Z" },
    // Entirely outside coverage -> must not appear as completed work
    { kind: "work", start: "2026-05-01T01:30:00Z", end: "2026-05-01T01:31:00Z", workId: "unobserved-job" },
  ]))
  const summary = summarizeRecords(records, "gapped")

  assert.equal(summary.observedMs, 2 * 3_600_000)
  assert.equal(summary.missingCoverageMs, 1 * 3_600_000)
  assert.equal(summary.missingCoverageGaps.length, 1)
  assert.equal(summary.hasMissingCoverage, true)
  assert.equal(summary.total.outageCount, 2)
  assert.equal(summary.total.downtimeMs, 20 * 60_000)
  // Observed uptime is 2h - 20m = 100m, NOT 3h - 20m = 160m
  assert.equal(summary.observedUptimeMs, 100 * 60_000)
  assert.equal(summary.maxHeartbeatGapMs, null)
  assert.equal(summary.distinctCompletedWork, 0)
  assert.equal(summary.outsideCoverageRecords, 3)
  assert.equal(summary.outsideCoverageDurationMs, 63 * 60_000)
  assert.equal(summary.hasUnmatchedEvents, true)
}

// 3. Zero coverage is never treated as healthy or 100% uptime.
{
  const noCov = summarizeRecords(parseJsonl(jsonl([
    { kind: "disconnect", start: "2026-05-01T00:10:00Z", end: "2026-05-01T00:15:00Z" },
  ])), "no-coverage")
  const empty = summarizeRecords(parseJsonl(""), "empty")

  for (const s of [noCov, empty]) {
    assert.equal(s.observedMs, 0)
    assert.equal(s.observedAvailabilityPct, null)
    assert.equal(s.total.disconnectsPerObservedHour, null)
    assert.equal(s.insufficientObservations, true)
    assert.equal(s.hasMissingCoverage, true)
  }

  const report = compareSummaries(noCov, empty)
  assert.equal(report.comparable, false)
  assert.equal(report.insufficientObservations, true)
  assert.equal(report.unmatchedWindows, true)
  const text = formatComparison(report)
  assert.match(text, /insufficient observations/)
  assert.match(text, /unmatched windows/)
  assert.match(text, /unobserved is not uptime/)
  assert.doesNotMatch(text, /100\.00%/)
}

// 4. Duplicate completions within coverage (both repeated records and completions > 1).
{
  const records = parseJsonl(jsonl([
    { kind: "coverage", start: "2026-05-01T00:00:00Z", end: "2026-05-01T02:00:00Z" },
    { kind: "work", start: "2026-05-01T00:05:00Z", end: "2026-05-01T00:06:00Z", workId: "w-1" },
    { kind: "work", start: "2026-05-01T00:10:00Z", end: "2026-05-01T00:11:00Z", workId: "w-1", completions: 1 },
    { kind: "work", start: "2026-05-01T00:20:00Z", end: "2026-05-01T00:21:00Z", workId: "w-2", completions: 3 },
    { kind: "work", start: "2026-05-01T00:30:00Z", end: "2026-05-01T00:30:00Z", workId: "w-3" },
    { kind: "work", start: "2026-05-01T00:40:00Z", end: "2026-05-01T00:41:00Z", workId: "w-zero", completions: 0 },
    { kind: "work", start: "2026-05-01T03:00:00Z", end: "2026-05-01T03:01:00Z", workId: "w-outside", completions: 2 },
  ]))
  const summary = summarizeRecords(records, "work")

  assert.equal(summary.distinctCompletedWork, 3)
  assert.equal(summary.totalCompletions, 6)
  assert.equal(summary.duplicateCompletions, 3)
  assert.deepEqual(summary.duplicateWorkIds, ["w-1", "w-2"])
  assert.equal(summary.outsideCoverageRecords, 1)
}

// 5. Reject malformed timestamps and invalid records.
{
  const badInputs: [string, string][] = [
    ["non-UTC offset", jsonl([{ kind: "coverage", start: "2026-05-01T00:00:00+02:00", end: "2026-05-01T01:00:00Z" }])],
    ["missing timezone", jsonl([{ kind: "coverage", start: "2026-05-01T00:00:00", end: "2026-05-01T01:00:00Z" }])],
    ["invalid calendar date", jsonl([{ kind: "coverage", start: "2026-02-30T00:00:00Z", end: "2026-03-01T00:00:00Z" }])],
    ["inverted interval", jsonl([{ kind: "disconnect", start: "2026-05-01T02:00:00Z", end: "2026-05-01T01:00:00Z" }])],
    ["unknown kind", jsonl([{ kind: "ping", start: "2026-05-01T00:00:00Z", end: "2026-05-01T01:00:00Z" }])],
    ["work without workId", jsonl([{ kind: "work", start: "2026-05-01T00:00:00Z", end: "2026-05-01T00:01:00Z" }])],
    ["negative completions", jsonl([{ kind: "work", start: "2026-05-01T00:00:00Z", end: "2026-05-01T00:01:00Z", workId: "w", completions: -1 }])],
    ["invalid JSON", "{not json}\n"],
  ]
  for (const [name, input] of badInputs) {
    assert.throws(() => parseJsonl(input), Error, `expected parseJsonl to reject ${name}`)
  }
}

// 6. Comparable before/after observations, unmatched window ratio, and end-to-end CLI invocation.
{
  const beforeJsonl = jsonl([
    { kind: "coverage", start: "2026-05-01T00:00:00Z", end: "2026-05-01T04:00:00Z" },
    { kind: "disconnect", start: "2026-05-01T00:30:00Z", end: "2026-05-01T00:32:00Z", cause: "heartbeat-timeout" },
    { kind: "disconnect", start: "2026-05-01T01:30:00Z", end: "2026-05-01T01:34:00Z", cause: "socket-drop" },
    { kind: "disconnect", start: "2026-05-01T02:00:00Z", end: "2026-05-01T02:01:00Z", cause: "deployment" },
    { kind: "disconnect", start: "2026-05-01T02:30:00Z", end: "2026-05-01T02:36:00Z", cause: "socket-drop" },
    { kind: "disconnect", start: "2026-05-01T03:30:00Z", end: "2026-05-01T03:32:00Z", cause: "socket-drop" },
    { kind: "heartbeat-gap", start: "2026-05-01T01:29:00Z", end: "2026-05-01T01:30:30Z" },
    { kind: "work", start: "2026-05-01T00:10:00Z", end: "2026-05-01T00:11:00Z", workId: "q-1" },
    { kind: "work", start: "2026-05-01T00:35:00Z", end: "2026-05-01T00:36:00Z", workId: "q-1" },
    { kind: "work", start: "2026-05-01T01:40:00Z", end: "2026-05-01T01:41:00Z", workId: "q-2", completions: 2 },
    { kind: "work", start: "2026-05-01T03:00:00Z", end: "2026-05-01T03:01:00Z", workId: "q-3" },
  ])
  const afterJsonl = jsonl([
    { kind: "coverage", start: "2026-05-02T00:00:00Z", end: "2026-05-02T04:00:00Z" },
    { kind: "disconnect", start: "2026-05-02T02:00:00Z", end: "2026-05-02T02:01:00Z", cause: "deployment" },
    { kind: "heartbeat-gap", start: "2026-05-02T01:00:00Z", end: "2026-05-02T01:00:15Z" },
    { kind: "work", start: "2026-05-02T00:10:00Z", end: "2026-05-02T00:11:00Z", workId: "q-4" },
    { kind: "work", start: "2026-05-02T01:10:00Z", end: "2026-05-02T01:11:00Z", workId: "q-5" },
    { kind: "work", start: "2026-05-02T02:10:00Z", end: "2026-05-02T02:11:00Z", workId: "q-6" },
    { kind: "work", start: "2026-05-02T03:10:00Z", end: "2026-05-02T03:11:00Z", workId: "q-7" },
  ])

  const beforeSummary = summarizeRecords(parseJsonl(beforeJsonl), "before.jsonl")
  const afterSummary = summarizeRecords(parseJsonl(afterJsonl), "after.jsonl")
  const report = compareSummaries(beforeSummary, afterSummary)

  assert.equal(report.comparable, true)
  assert.equal(report.unmatchedWindows, false)
  assert.equal(report.insufficientObservations, false)
  assert.equal(report.windowRatio, 1)
  assert.deepEqual(report.warnings, [])

  assert.equal(beforeSummary.total.disconnectsPerObservedHour, 1.25)
  assert.equal(beforeSummary.genuine.disconnectsPerObservedHour, 1)
  assert.equal(beforeSummary.deployment.disconnectsPerObservedHour, 0.25)
  assert.equal(beforeSummary.total.downtimeMs, 15 * 60_000)
  assert.equal(beforeSummary.total.medianOutageMs, 2 * 60_000)
  assert.equal(beforeSummary.total.maxOutageMs, 6 * 60_000)
  assert.equal(beforeSummary.maxHeartbeatGapMs, 90_000)
  assert.equal(beforeSummary.distinctCompletedWork, 3)
  assert.equal(beforeSummary.duplicateCompletions, 2)

  assert.equal(afterSummary.total.disconnectsPerObservedHour, 0.25)
  assert.equal(afterSummary.genuine.disconnectsPerObservedHour, 0)
  assert.equal(afterSummary.deployment.disconnectsPerObservedHour, 0.25)
  assert.equal(afterSummary.total.downtimeMs, 1 * 60_000)
  assert.equal(afterSummary.maxHeartbeatGapMs, 15_000)
  assert.equal(afterSummary.distinctCompletedWork, 4)
  assert.equal(afterSummary.duplicateCompletions, 0)

  // Unmatched window ratio (4h vs 1h -> 4x > 2x)
  const shortAfter = summarizeRecords(parseJsonl(jsonl([
    { kind: "coverage", start: "2026-05-02T00:00:00Z", end: "2026-05-02T01:00:00Z" },
  ])), "short.jsonl")
  const unmatched = compareSummaries(beforeSummary, shortAfter)
  assert.equal(unmatched.comparable, false)
  assert.equal(unmatched.insufficientObservations, false)
  assert.equal(unmatched.unmatchedWindows, true)
  assert.equal(unmatched.windowRatio, 4)

  // Duration formatting sanity
  assert.equal(formatDuration(null), "n/a")
  assert.equal(formatDuration(0), "0s")
  assert.equal(formatDuration(90_000), "1m 30s")

  // Repeatable CLI invocation: bun deploy/delta-stability.ts BEFORE.jsonl AFTER.jsonl
  const dir = mkdtempSync(join(tmpdir(), "delta-stability-"))
  try {
    const beforeFile = join(dir, "BEFORE.jsonl")
    const afterFile = join(dir, "AFTER.jsonl")
    const badFile = join(dir, "BAD.jsonl")
    writeFileSync(beforeFile, beforeJsonl, "utf8")
    writeFileSync(afterFile, afterJsonl, "utf8")
    writeFileSync(badFile, jsonl([{ kind: "coverage", start: "not-a-timestamp", end: "2026-05-01T01:00:00Z" }]), "utf8")

    const ok = Bun.spawnSync([process.execPath, cliPath, beforeFile, afterFile], {
      stdout: "pipe",
      stderr: "pipe",
    })
    assert.equal(ok.exitCode, 0, ok.stderr.toString())
    const out = ok.stdout.toString()
    assert.match(out, /Comparison status: comparable/)
    assert.match(out, /Observed hours: 4\.00h/)
    assert.match(out, /Disconnects per observed hour \(total\): 1\.25\/h/)
    assert.match(out, /Disconnects per observed hour \(total\): 0\.25\/h/)
    assert.match(out, /Genuine outages: 4 \(1\.00\/h\)/)
    assert.match(out, /Genuine outages: 0 \(0\.00\/h\)/)
    assert.match(out, /Deployment outages: 1 \(0\.25\/h\)/)
    assert.match(out, /Total downtime: 15m/)
    assert.match(out, /Median outage: 2m/)
    assert.match(out, /Maximum outage: 6m/)
    assert.match(out, /Maximum heartbeat gap: 1m 30s/)
    assert.match(out, /Maximum heartbeat gap: 15s/)
    assert.match(out, /Distinct completed work: 3/)
    assert.match(out, /Duplicate completions: 2 \[q-1, q-2\]/)
    assert.match(out, /Distinct completed work: 4/)
    assert.match(out, /Duplicate completions: 0/)

    const bad = Bun.spawnSync([process.execPath, cliPath, badFile, afterFile], {
      stdout: "pipe",
      stderr: "pipe",
    })
    assert.notEqual(bad.exitCode, 0)
    assert.match(bad.stderr.toString(), /malformed UTC ISO timestamp/)

    const usage = Bun.spawnSync([process.execPath, cliPath], {
      stdout: "pipe",
      stderr: "pipe",
    })
    assert.notEqual(usage.exitCode, 0)
    assert.match(usage.stderr.toString(), /Usage: bun deploy\/delta-stability\.ts BEFORE\.jsonl AFTER\.jsonl/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log("All delta-stability tests passed.")
