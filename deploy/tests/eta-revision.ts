import assert from "node:assert/strict"
import { asOf } from "../../src/eta.ts"
import { eta, type EtaPresentation } from "../../src/status/eta.ts"
import { compareEta, etaSnapshot, type EtaSnapshot } from "../../src/status/eta-revision.ts"
import { delayCases } from "./eta-delay-fixtures.ts"

const M = 60_000
function shown(at: number, middleMin?: number, upperMin?: number, over: Partial<EtaPresentation> = {}): EtaSnapshot {
  return {
    at: at * M,
    presentation: { quest: "q", start: "shown", target: "live", version: "eta-2:test", middleMin, upperMin, ...over },
    middleMs: (middleMin ?? upperMin ?? 0) * M,
    highMs: (upperMin ?? middleMin ?? 0) * M,
  }
}

const old = shown(0, 15, 30)
const cause = {
  longer: "Takes longer: the Angel requested a fix",
  reasonAt: M,
  reasonBound: "middleMin" as const,
}
const later = { ...shown(2, 25, 45), ...cause }
const change = { bound: "middleMin", previousMin: 15, currentMin: 25, deltaMin: 12 }
assert.deepEqual(compareEta(old, later), { ...change, reason: "the Angel requested a fix" })
assert.deepEqual(compareEta(old, { ...later, reasonAt: 0 }), change)
assert.deepEqual(compareEta(old, { ...later, reasonAt: 3 * M }), change)
assert.deepEqual(compareEta(old, { ...later, reasonAt: undefined }), change)
assert.deepEqual(compareEta(old, { ...later, reasonBound: "upperMin" }), change)
assert.deepEqual(compareEta(later, { ...shown(4, 30), ...cause }),
  { bound: "middleMin", previousMin: 25, currentMin: 30, deltaMin: 7 })
assert.deepEqual(compareEta(old, { ...shown(2, 10, 45), ...cause }),
  { bound: "middleMin", previousMin: 15, currentMin: 10, deltaMin: -3 })
assert.deepEqual(compareEta(old, shown(0.5, 16)),
  { bound: "middleMin", previousMin: 15, currentMin: 16, deltaMin: 2 })
assert.deepEqual(compareEta(old, shown(0.5, 13)),
  { bound: "middleMin", previousMin: 15, currentMin: 13, deltaMin: -2 })

const upper = { bound: "upperMin", previousMin: 30, currentMin: 40, deltaMin: 12 }
assert.deepEqual(compareEta(old, shown(2, undefined, 40)), upper)
assert.deepEqual(compareEta(shown(0, undefined, 30), shown(2, 25, 40)), upper)
assert.deepEqual(compareEta(old, { ...shown(2, 13, 40), ...cause }), upper)
assert.deepEqual(compareEta(old, shown(0, 15, 40)), { ...upper, deltaMin: 10 })
assert.equal(compareEta(shown(0, 10), shown(1, undefined, 40)), undefined)
assert.equal(compareEta(old, shown(1, 14, 30)), undefined)
assert.equal(compareEta(old, old), undefined)
assert.equal(compareEta(later, old), undefined)
assert.equal(compareEta(old, shown(3, 15, 30)), undefined)
assert.equal(compareEta({ ...shown(0, 25), middleMs: 22.5 * M }, shown(2.5, 20)), undefined)
assert.equal(compareEta({ ...shown(0, 25), middleMs: 22.5 * M },
  { ...shown(0.5, 20), middleMs: 22 * M }), undefined)
assert.deepEqual(compareEta({ ...shown(0, 25), middleMs: 23 * M }, { ...shown(2, 30), middleMs: 32 * M }),
  { bound: "middleMin", previousMin: 25, currentMin: 30, deltaMin: 7 })

for (const start of ["go", "decision"] as const) {
  const pending = shown(0, 15, undefined, { start })
  assert.deepEqual(compareEta(pending, shown(90, 25, undefined, { start })), { ...change, deltaMin: 10 })
  assert.equal(compareEta(pending, later), undefined)
}
assert.equal(compareEta(shown(0, 10, undefined, { start: "go" }), shown(1, 15, undefined, { start: "decision" })), undefined)
assert.equal(compareEta(old, shown(1, 25, 40, { target: "done" })), undefined)
assert.equal(compareEta(old, shown(1, 25, 40, { quest: "other" })), undefined)
assert.equal(etaSnapshot({ known: false, middle: 0, low: 0, high: 0, text: "Too early to say" }), undefined)

// Read the numbers independently from the actual label, including an upper-only transition.
function minutes(text: string, label: string) {
  const match = text.match(new RegExp(label + " (\\d+) (min|h)(?: (\\d+))?"))
  assert.ok(match, text)
  return match[2] === "min" ? Number(match[1]) : Number(match[1]) * 60 + Number(match[3] ?? 0)
}

const cases = delayCases()
for (const name of ["angel", "unexplained"]) {
  const c = cases.find(x => x.name === name)!
  const prior = asOf(c.quest, c.tasks, c.beforeAt)
  const before = eta(prior.quest, prior.tasks, c.usualMap, { now: c.beforeAt })!
  const after = eta(c.quest, c.tasks, c.usualMap, { now: c.afterAt })!
  assert.equal(before.issuedAt, c.afterAt - 30_000)
  assert.equal(after.issuedAt, c.afterAt)
  assert.equal(after.reasonAt, name === "angel" ? c.afterAt : undefined)
  const midpoint = before.text.includes("about") && after.text.includes("about")
  const label = midpoint ? "about" : "at most"
  const previousMin = minutes(before.text, label)
  const currentMin = minutes(after.text, label)
  const revision = compareEta(etaSnapshot(before)!, etaSnapshot(after)!)
  assert.ok(currentMin > previousMin)
  assert.deepEqual(revision, {
    bound: midpoint ? "middleMin" : "upperMin", previousMin, currentMin,
    deltaMin: currentMin - previousMin + 1,
    ...(name === "angel" && { reason: "the Angel requested a fix" }),
  })
  assert.equal(compareEta(etaSnapshot(after)!, etaSnapshot(after)!), undefined)
  console.log(name, before.text, "->", after.text, revision)
}
