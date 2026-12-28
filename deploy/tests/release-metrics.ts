import assert from "node:assert/strict"
import type { EtaReceipt } from "../../src/eta-release.ts"
import type { GoalHistory } from "../../src/release-metrics.ts"
import type { Quest } from "../../src/types.ts"

assert.ok(await Bun.file(new URL("../../src/release-metrics.ts", import.meta.url)).exists(),
  "Release goals need an approved working-time metric")
const { approvedMetrics, compareGoal, goalWeek, sampleMetric } = await import("../../src/release-metrics.ts")

const at = Date.UTC(2026, 11, 14)
const week = 604_800_000
assert.equal(goalWeek, week)
const metric = "working-ms"
assert.deepEqual(approvedMetrics.map(m => m.id), [metric])
assert.equal(approvedMetrics[0]!.eligibility, "global-owner")

function quest(id: string, ended: number, duration: number): Quest {
  const start = ended - duration
  return {
    id, n: 1, title: id, goal: id, project: "here", round: 1, state: "delivered",
    at: start, ended, commit: "a".repeat(40),
    events: [{ what: "posted", at: start }, { what: "delivered", at: ended }],
  }
}
const target = quest("target", at, 900)
function receipt(q: Quest): EtaReceipt {
  return { quest: q.id, at: q.ended!, kind: "live", ref: q.commit! }
}

// Test-only metric adapter. Inject synthetic deliveries into the approved
// measure so no fixture ID, switch or alternative data reader ships.
function fixtureMetric(quests: Quest[], overrides: Partial<GoalHistory> = {}) {
  const history = {
    project: "here", owner: true, tasks: [], quests: [target, ...quests],
    receipts: [target, ...quests].map(receipt), ...overrides,
  }
  const baseline = sampleMetric(metric, target, "baseline", history)!
  const outcome = sampleMetric(metric, target, "outcome", history)!
  return { baseline, outcome, verdict: compareGoal(metric, baseline, outcome), history }
}

const first = quest("first", at - week, 100)
const last = quest("last", at - 1, 300)
const paused = quest("paused", at, 200)
paused.events!.splice(1, 0, { what: "paused", at: at - 150 }, { what: "resumed", at: at - 50 })
const rows = [
  first, last, paused, quest("zero", at + week - 1, 0),
  quest("early", at - week - 1, 800), quest("late", at + week, 800),
  { ...quest("elsewhere", at, 800), project: "there" },
  { ...quest("small", at, 800), small: true },
  { ...quest("partial", at, 800), events: [] },
  { ...quest("report", at, 800), report: { short: "x", text: "x", suggests: [] } },
  { ...quest("stopped", at, 800), state: "stopped" as const },
  quest("repo", at, 800), quest("stale", at, 800), quest("unknown", at, 800),
]
const receipts = [target, ...rows].filter(q => q.id !== "unknown").map(receipt)
for (const r of receipts) {
  if (r.quest === "repo") r.kind = "repository"
  if (r.quest === "stale") r.at--
}
const edges = fixtureMetric(rows, { receipts, quests: [target, ...rows, first] })
assert.deepEqual(edges.baseline.sample, { from: at - week, to: at, n: 2, value: 200 })
assert.deepEqual(edges.outcome.sample, { from: at, to: at + week, n: 2, value: 50 })
assert.equal(edges.verdict, "low-sample")
assert.equal(fixtureMetric(rows, { receipts: [] }).verdict, "missing")
assert.equal(fixtureMetric(rows, { owner: false }).verdict, "unavailable")
assert.equal(fixtureMetric(rows, { project: "there" }).verdict, "unavailable")
for (const id of ["fixture", "abandoned-uploads", "__proto__"]) {
  assert.equal(sampleMetric(id, target, "baseline", edges.history), undefined)
  assert.equal(compareGoal(id, edges.baseline, edges.outcome), "unavailable")
}

function weeks(before: number[], after: number[]) {
  return fixtureMetric([
    ...before.map((ms, i) => quest("a" + i, at - week + i, ms)),
    ...after.map((ms, i) => quest("b" + i, at + i, ms)),
  ])
}

const slow = [90, 95, 100, 100, 105, 110, 120]
const fast = [0, 5, 10, 10, 15, 20, 25]
const win = weeks(slow, fast)
assert.equal(win.verdict, "improved")
assert.equal(weeks(fast, slow).verdict, "worse")
assert.equal(weeks(slow, slow).verdict, "inconclusive")
assert.equal(weeks(slow, [...fast, 90]).verdict, "inconclusive")
assert.equal(weeks(slow, [...fast, 140]).verdict, "inconclusive")
assert.equal(weeks(slow.slice(1), fast).verdict, "low-sample")
assert.equal(weeks(slow, fast.slice(1)).verdict, "low-sample")
const zero = weeks(slow, fast.map(() => 0))
assert.equal(zero.outcome.sample.value, 0)
assert.equal(zero.verdict, "improved")
const empty = weeks(slow, [])
assert.equal(empty.outcome.sample.value, null)
assert.equal(empty.verdict, "missing")
assert.equal(weeks([], fast).verdict, "missing")
assert.equal(compareGoal(metric, win.baseline, { ...win.outcome, metric: "fixture" }), "unavailable")
assert.equal(compareGoal(metric, win.baseline, { ...win.outcome, unit: "s" as "ms" }), "unavailable")
assert.equal(compareGoal(metric, win.baseline, { ...win.outcome, cohort: "other" }), "unavailable")
assert.equal(compareGoal(metric, win.baseline, {
  ...win.outcome, sample: { ...win.outcome.sample, to: at + week - 1 },
}), "unavailable")
console.log("Seven days, verified deliveries only", win.baseline.sample, win.outcome.sample, win.verdict)
console.log("Boundaries, pauses, access, missing, zero, low samples, worsening and uncertainty passed")

// A saved comparison can outlive approval for its metric.
const { readGoalView } = await import("../../src/web/game/release-goal.tsx")
const saved = { metric, verdict: win.verdict, baseline: win.baseline.sample, outcome: win.outcome.sample }
const visible = readGoalView(saved, approvedMetrics)
assert.equal(visible.verdict, "improved")
assert.deepEqual(visible.baseline, { ...saved.baseline, unit: "ms" })
assert.deepEqual(visible.outcome, { ...saved.outcome, unit: "ms" })
const withdrawn = readGoalView(saved, [])
assert.equal(withdrawn.verdict, "unavailable", "A withdrawn metric must no longer show improvement")
assert.equal(withdrawn.baseline, undefined)
assert.equal(withdrawn.outcome, undefined)
console.log("After metric approval was withdrawn", withdrawn.verdict, "with both samples hidden")
