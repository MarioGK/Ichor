import assert from "node:assert/strict"
import type { Quest } from "../../src/types.ts"
import type { Evidence } from "../eta-evidence.ts"

assert.ok(await Bun.file(new URL("../eta-outcomes.ts", import.meta.url)).exists(), "The ETA audit must resolve one outcome per quest")
const { auditRows } = await import("../eta-outcomes.ts")

type Fact = Evidence["facts"][string]
type First = NonNullable<Fact["first"]>
const minute = (n: number) => 1_780_000_000_000 + n * 60_000
const active: Quest = {
  id: "q1", n: 1, project: "p1", title: "", goal: "", round: 0, at: minute(0), state: "working",
}
const delivered: Quest = { ...active, state: "delivered", ended: minute(9) }
const first: First = {
  kind: "observed", at: minute(1), midMin: 4, highMin: 6, condition: "none", target: "live",
}
const live = { kind: "live", at: minute(8) } as const
function data(quests: Quest[], fact: Fact, cutoff = minute(10)): Evidence {
  return { source: "fixture", cutoff, gaps: [], quests, tasks: [], facts: { q1: fact }, repairs: [] }
}
function row(q: Quest, changes: Partial<First> = {}, finish?: Fact["finish"], cutoff?: number) {
  return auditRows(data([q], { first: { ...first, ...changes }, finish, gaps: [] }, cutoff))[0]!
}

const input = data([
  { ...active, id: "q2" }, active, delivered, delivered, { ...active, id: "future", at: minute(11) },
], { first, finish: live, gaps: ["source gap"] })
input.facts.q2 = { first, gaps: [] }
const saved = structuredClone(input)
const rows = auditRows(input)
assert.deepEqual(rows.map(r => r.id), ["q1", "q2"])
assert.deepEqual(rows[0], {
  id: "q1", at: minute(1), startAt: minute(1), endAt: minute(8),
  midDueAt: minute(5), highDueAt: minute(7), evidence: "observed", finish: "live",
  outcome: "completed", unfinished: false, midOverdue: false, highOverdue: false, gaps: ["source gap"],
})
assert.deepEqual(input, saved)
assert.deepEqual(auditRows({ ...input, quests: [...input.quests].reverse() }), rows)

const go = row({ ...active, events: [
  { what: "paused", at: minute(5) }, { what: "resumed", at: minute(9) },
] }, { condition: "go", triggerAt: minute(4) })
assert.equal(go.startAt, minute(4))
assert.equal(go.midDueAt, minute(8))
assert.equal(go.highDueAt, minute(10))
assert.equal(go.midOverdue, true)
assert.equal(go.highOverdue, false)
assert.equal(row(active, {}, undefined, minute(7) + 1).highOverdue, true)
assert.equal(row(active, {}, undefined, minute(5)).midOverdue, false)

for (const triggerAt of [undefined, minute(11)]) {
  const waiting = row(active, { condition: "decision", triggerAt })
  assert.equal(waiting.outcome, "pending")
  assert.equal(waiting.unfinished, true)
  assert.equal(waiting.startAt, undefined)
  assert.equal(waiting.midDueAt, undefined)
  assert.equal(waiting.highOverdue, false)
}
assert.equal(row(active, { condition: "go", triggerAt: minute(0) }).outcome, "invalid")
assert.equal(row(delivered, { condition: "decision", triggerAt: minute(9) }, live).outcome, "invalid")
assert.equal(row(delivered, { at: minute(9) }, live).outcome, "invalid")
assert.equal(row(active, { midMin: 7 }).outcome, "invalid")
assert.equal(row(active, { highMin: -1 }).outcome, "invalid")

for (const state of ["delivered", "stopped"] as const) {
  const open = row({ ...active, state, ended: minute(12) }, {}, { ...live, at: minute(12) })
  assert.equal(open.outcome, "unfinished")
  assert.equal(open.finish, "unknown")
  assert.equal(open.endAt, minute(10))
  assert.ok(open.unfinished && open.highOverdue)
}
const stopped = row({ ...delivered, state: "stopped" })
assert.equal(stopped.outcome, "stopped")
assert.equal(stopped.endAt, minute(9))
assert.ok(!stopped.unfinished && !stopped.midOverdue)
const unverified = row(delivered)
assert.equal(unverified.outcome, "unverified")
assert.equal(unverified.endAt, minute(9))
assert.equal(unverified.unfinished, false)
assert.equal(row(delivered, {}, { ...live, kind: "unknown" }).outcome, "unverified")
assert.equal(row(delivered, { target: "unknown" }, live).outcome, "unverified")
assert.equal(row(delivered, {}, { ...live, kind: "repository" }).outcome, "mismatch")
assert.equal(row(delivered, { target: "done" }, live).outcome, "mismatch")
assert.equal(row(delivered, { target: "done" }, { ...live, kind: "repository" }).outcome, "completed")
assert.equal(row(delivered, { target: "report" }, { ...live, kind: "report" }).outcome, "completed")

const upperOnly = row(delivered, { midMin: undefined }, live)
assert.equal(upperOnly.outcome, "completed")
assert.equal(upperOnly.midDueAt, undefined)
assert.equal(upperOnly.highDueAt, minute(7))
const midOnly = row(active, { highMin: undefined })
assert.equal(midOnly.highDueAt, undefined)
assert.ok(midOnly.midOverdue && !midOnly.highOverdue)
const missing = row(active, { midMin: undefined, highMin: undefined })
assert.equal(missing.evidence, "observed")
assert.equal(missing.outcome, "missing")
assert.equal(missing.unfinished, true)
const fallback = auditRows(data([active], { gaps: ["no saved estimate"] }))[0]!
assert.equal(fallback.unfinished, true)
assert.notEqual(fallback.evidence, "observed")
assert.ok(fallback.gaps.includes("no saved estimate"))
assert.ok(fallback.gaps.includes("missing observed first estimate"))
const replay = row(delivered, { kind: "reconstructed" }, live)
assert.equal(replay.evidence, "reconstructed")
assert.ok(replay.gaps.includes("missing observed first estimate"))

console.log("ETA outcomes: unique quests, conditional clocks, cutoff, finish evidence and independent bounds")
