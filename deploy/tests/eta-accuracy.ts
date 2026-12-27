import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { AuditRow } from "../eta-outcomes.ts"

assert.ok(existsSync(new URL("../eta-accuracy.ts", import.meta.url)), "First ETA deadline accuracy is unavailable")
const { accuracy } = await import("../eta-accuracy.ts")

const end = 1_780_000_000_000
function row(id: string, fields: Partial<AuditRow> = {}): AuditRow {
  return {
    id, at: end - 1000, endAt: end, evidence: "observed", finish: "live", outcome: "completed",
    unfinished: false, midOverdue: false, highOverdue: false, gaps: [], ...fields,
  }
}

const empty = { eligible: 0, hits: 0, pct: null, medianSignedMs: null, medianAbsoluteMs: null, worst: [] }
const blank = accuracy([])
assert.equal(blank.coverage.total, 0)
assert.deepEqual(blank.groups.map(g => [g.evidence, g.finish]), [
  ["observed", "live"], ["observed", "repository"], ["observed", "report"], ["observed", "unknown"],
  ["reconstructed", "live"], ["reconstructed", "repository"], ["reconstructed", "report"], ["reconstructed", "unknown"],
])
for (const group of blank.groups) {
  assert.deepEqual(group.mid, empty)
  assert.deepEqual(group.high, empty)
}

const sample = [
  row("early", { midDueAt: end + 11, highDueAt: end + 20 }),
  row("equal", { midDueAt: end, highDueAt: end + 2 }),
  row("late", { midDueAt: end - 4, highDueAt: end }),
  row("z", { midDueAt: end - 9, highDueAt: end - 1 }),
  row("a", { midDueAt: end - 9 }),
  row("mid", { midDueAt: end - 3 }),
  row("high", { highDueAt: end - 2 }),
]
const measured = accuracy(sample)
const live = measured.groups[0]!
assert.deepEqual(live.mid, {
  eligible: 6, hits: 2, pct: 100 / 3, medianSignedMs: 3.5, medianAbsoluteMs: 6.5,
  worst: [{ id: "z", overrunMs: 9 }, { id: "a", overrunMs: 9 }, { id: "late", overrunMs: 4 }, { id: "mid", overrunMs: 3 }],
})
assert.deepEqual(live.high, {
  eligible: 5, hits: 3, pct: 60, medianSignedMs: 0, medianAbsoluteMs: 2,
  worst: [{ id: "high", overrunMs: 2 }, { id: "z", overrunMs: 1 }],
})
assert.equal(measured.coverage.uncertainty.missingObservedMid, 1)
assert.equal(measured.coverage.uncertainty.missingObservedHigh, 2)
assert.deepEqual(accuracy([row("early", { at: end - 1 }), ...sample, ...sample]), measured)

const deadlines = { midDueAt: end - 10, highDueAt: end - 5 }
const excluded = (["stopped", "pending", "unverified", "mismatch", "invalid", "missing"] as const)
  .map(outcome => row(outcome, { ...deadlines, outcome }))
const { coverage, groups } = accuracy([
  ...excluded,
  row("open", { ...deadlines, outcome: "unfinished", unfinished: true, midOverdue: true, highOverdue: true }),
  row("running", { midDueAt: end - 1, highDueAt: end + 1, outcome: "unfinished", unfinished: true, midOverdue: true }),
  row("absent", { evidence: "missing", gaps: ["estimate", "estimate"] }),
  row("replay", { evidence: "reconstructed", finish: "repository", midDueAt: end + 7, gaps: ["estimate", "high"] }),
  row("written", { finish: "report", highDueAt: end }),
])
assert.deepEqual(coverage.outcomes, {
  completed: 3, unfinished: 2, stopped: 1, pending: 1, unverified: 1, mismatch: 1, invalid: 1, missing: 1,
})
assert.deepEqual(coverage.evidence, { observed: 9, reconstructed: 1, missing: 1 })
assert.equal(coverage.total, 11)
assert.equal(coverage.missingObserved, 2)
assert.equal(coverage.unfinished, 2)
assert.equal(coverage.midOverdue, 2)
assert.equal(coverage.highOverdue, 1)
assert.deepEqual(coverage.gaps, { estimate: 2, high: 1 })
assert.equal(coverage.uncertainty.censored, 2)
assert.equal(coverage.uncertainty.missingObservedMid, 3)
assert.equal(coverage.uncertainty.missingObservedHigh, 2)
const hit = { eligible: 1, hits: 1, pct: 100, medianSignedMs: 0, medianAbsoluteMs: 0, worst: [] }
for (const group of groups) {
  const replay = group.evidence === "reconstructed" && group.finish === "repository"
  const report = group.evidence === "observed" && group.finish === "report"
  assert.deepEqual(group.mid, replay ? { ...hit, medianSignedMs: -7, medianAbsoluteMs: 7 } : empty)
  assert.deepEqual(group.high, report ? hit : empty)
}
console.log("ETA accuracy: independent deadlines, medians, stable overruns, coverage and exclusions passed")
