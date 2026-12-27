import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { Quest } from "../../src/types.ts"
import type { AuditRow } from "../eta-outcomes.ts"

assert.ok(existsSync(new URL("../eta-rank.ts", import.meta.url)), "ETA cause rankings are absent")
const { rankDelays } = await import("../eta-rank.ts")

const at = 1_780_000_000_000
const quest = {
  id: "a", events: [
    { at, what: "paused" }, { at: at + 40, what: "resumed" },
    { at: at + 40, what: "begun", n: 1 }, { at: at + 50, what: "done", n: 1 },
    { at: at + 50, what: "paused" }, { at: at + 110, what: "resumed" },
  ],
} as Quest
const observed: AuditRow = {
  id: "a", at, startAt: at + 10, endAt: at + 100, midDueAt: at + 25, highDueAt: at + 60,
  evidence: "observed", finish: "live", outcome: "completed", unfinished: false,
  midOverdue: false, highOverdue: false, gaps: [],
}
const reconstructed: AuditRow = {
  ...observed, id: "b", evidence: "reconstructed", startAt: at, endAt: at + 10,
  midDueAt: undefined, highDueAt: at + 7, outcome: "unfinished", unfinished: true, highOverdue: true,
}
const missing: AuditRow = {
  ...observed, id: "c", evidence: "missing", outcome: "missing", startAt: undefined,
  endAt: at + 10, midDueAt: undefined, highDueAt: undefined,
}
const repairs = [
  { cause: "owner", n: 9 }, { cause: "owner", n: 2 }, { cause: "owner", n: 9 },
  { cause: "unknown", n: 1 }, { cause: "private text", n: 4 }, { cause: "retry", n: 6 },
  { cause: "work", n: 0 },
]
const result = rankDelays([quest, quest], [missing, observed, reconstructed, observed], repairs)
assert.deepEqual(result, rankDelays([quest], [observed, reconstructed, missing], repairs))
const { rankings, windows } = result
assert.deepEqual(windows.map(w => w.id), ["a", "b", "c"])
for (const w of windows) {
  assert.equal(w.elapsedMs, w.endAt - w.at)
  assert.equal(w.prePromiseMs + w.promiseMs + w.unscoredMs, w.elapsedMs)
  for (const key of ["elapsedMs", "prePromiseMs", "promiseMs", "unscoredMs", "midOverrunMs", "highOverrunMs"] as const) {
    assert.equal(w.causes.reduce((sum, cause) => sum + cause[key], 0), w[key])
  }
}
assert.deepEqual(windows.map(w => [w.prePromiseMs, w.promiseMs, w.unscoredMs, w.midOverrunMs, w.highOverrunMs]), [
  [10, 90, 0, 75, 40], [0, 10, 0, 0, 3], [0, 0, 10, 0, 0],
])
assert.deepEqual(rankings.all.byElapsed.map(r => [r.cause, r.elapsedMs]), [["owner", 90], ["unknown", 20], ["work", 10]])
assert.deepEqual(rankings.all.byFrequency.map(r => [r.cause, r.quests]), [["unknown", 2], ["owner", 1], ["work", 1]])
assert.deepEqual(rankings.all.byElapsed[0], {
  cause: "owner", elapsedMs: 90, prePromiseMs: 10, promiseMs: 80, unscoredMs: 0,
  midOverrunMs: 65, highOverrunMs: 40, quests: 1, midOverrunQuests: 1, highOverrunQuests: 1, repairs: [2, 9],
})
assert.deepEqual(rankings.all.byElapsed.slice(1).map(r => r.repairs), [[], []])
assert.deepEqual(rankings.unsupportedRepairIndexes, [3, 4, 5, 6])
assert.ok(!JSON.stringify(result).includes("private text"))
assert.equal(rankings.observed.quests, 1)
assert.equal(rankings.missing.byElapsed[0]?.unscoredMs, 10)
assert.deepEqual(rankings.unfinished, rankings.reconstructed)
assert.equal(rankings.unfinished.byElapsed[0]?.highOverrunQuests, 1)
assert.equal(rankings.unfinished.byElapsed[0]?.midOverrunQuests, 0)

const tie = rankDelays([quest], [{
  ...observed, at: at + 30, startAt: at + 30, endAt: at + 50, midDueAt: at + 40, highDueAt: undefined,
}], [])
assert.deepEqual(tie.rankings.all.byElapsed.map(r => [r.cause, r.midOverrunQuests, r.highOverrunMs]), [
  ["owner", 0, 0], ["work", 1, 0],
])
const pending = rankDelays([quest], [{
  ...observed, outcome: "pending", unfinished: true, startAt: undefined,
}], []).windows[0]!
assert.deepEqual([pending.unscoredMs, pending.midOverrunMs, pending.highOverrunMs], [100, 0, 0])

console.log("ETA cause windows reconcile elapsed and overdue time, unique frequencies and repair links")
