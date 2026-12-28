import assert from "node:assert/strict"
import { asOf, estimateWithBehind, ETA_STEP_MS } from "../../src/eta.ts"
import { eta, type QuestEta } from "../../src/status.ts"
import { delayCases, type DelayCase } from "./eta-delay-fixtures.ts"

const M = 60_000
const numbers = (e: QuestEta) => [e.low, e.middle, e.high]

function read(c: DelayCase, now: number) {
  const { quest, tasks } = now === c.beforeAt ? asOf(c.quest, c.tasks, now) : c
  const result = eta(quest, tasks, c.usualMap, { now })
  assert.ok(result?.known, c.name)
  assert.deepEqual(eta(quest, tasks, c.usualMap, { now }), result, c.name + " repeated read")
  // Compare every formatted result against the underlying forecast without attribution.
  const snap = asOf(c.quest, c.tasks, now)
  const raw = estimateWithBehind({ ...quest, events: snap.quest.events }, tasks, c.usualMap.forecast!,
    Math.floor(now / ETA_STEP_MS) * ETA_STEP_MS)
  assert.deepEqual(numbers(result), [raw.lowMs, raw.middleMs, raw.highMs], c.name)
  return result
}

const cases = delayCases()
const original = structuredClone(cases)
const results = new Map<string, { before: QuestEta; after: QuestEta }>()
const show = (e: QuestEta) => `"${e.text}" [low, middle, high] ms = [${numbers(e)}], reason = ${e.longer ?? "none"}`

// Print the entire comparison on the old checkout too, before rejecting its reasons.
for (const c of cases) {
  const before = read(c, c.beforeAt)
  const after = read(c, c.afterAt)
  console.log(`${c.name}: ${show(before)} -> ${show(after)}`)
  assert.ok(!results.has(c.name), c.name)
  results.set(c.name, { before, after })
}
assert.deepEqual(cases, original, "reads must preserve histories, tasks and forecast inputs")

const pair = (name: string) => {
  const result = results.get(name)
  assert.ok(result, name)
  return [numbers(result.before), numbers(result.after)]
}
assert.deepEqual(pair("angel"), pair("unexplained"), "provenance alone cannot change either forecast")
assert.deepEqual(pair("unchanged")[0], pair("unchanged")[1])
for (const name of ["angel", "unexplained", "check", "merge", "live", "stale return"]) {
  const { before, after } = results.get(name)!
  assert.ok(after.middle - before.middle >= Math.max(10 * M, before.middle * 0.2), name)
  assert.ok(after.high > before.high, name)
  assert.notEqual(after.short, before.short, name)
}
for (const name of ["angel", "unexplained"]) {
  const { before, after } = results.get(name)!
  assert.deepEqual([before.middle, after.middle], [10 * M, 41 * M], name)
}

const reasons = new Map([
  ["angel", "Takes longer: the Angel requested a fix"],
  ["check", "Takes longer: a check failed"],
  ["merge", "Takes longer: other work had to be joined"],
  ["live", "Takes longer: live verification failed"],
])
for (const [name, { before, after }] of results) {
  assert.equal(before.longer, undefined, name + " before")
  assert.equal(after.longer, reasons.get(name), name + " after")
}
