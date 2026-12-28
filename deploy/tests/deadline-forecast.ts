import assert from "node:assert/strict"
import { ETA_STEP_MS, type Forecast } from "../../src/eta.ts"
import { deadlineForecast } from "../../src/status/deadline-forecast.ts"
import { eta } from "../../src/status/eta.ts"
import type { Usual } from "../../src/status/shared.ts"
import type { Quest, Task } from "../../src/types.ts"
import { delayCases } from "./eta-delay-fixtures.ts"

// The fixture trains the real model on forty deliveries before these quests.
const seed = delayCases()[0]!
const step = Math.floor(seed.afterAt / ETA_STEP_MS) * ETA_STEP_MS
const opts = { now: step + ETA_STEP_MS - 1, live: true }
const project = seed.quest.project
const base: Quest = {
  id: "target", n: 51, project, state: "posted", at: step, round: 1, title: "", goal: "",
  deadline: { at: step, zone: "UTC" },
}
const fast: Quest = { ...base, id: "fast", n: 52, state: "pushing" }
const slow: Quest = { ...base, id: "slow", n: 53 }
function snapshot(openQuests: Quest[], extra: Partial<Forecast> = {}): Usual {
  return { live: true, forecast: { ...seed.usualMap.forecast!, openQuests, ...extra } }
}
const map = snapshot([fast, slow])
function completion(q: Quest, usual = map) {
  const e = eta(q, [], usual, opts)
  assert.ok(e?.known && !e.atMostOnly)
  return step + e.middle
}
function check(q: Quest, at: number, dependencyN?: number, usual = map) {
  const target = { ...q, deadline: { at, zone: "UTC" } }
  const forecastAt = completion(target, usual)
  assert.deepEqual(deadlineForecast(target, [], usual, opts),
    dependencyN === undefined ? { forecastAt } : { forecastAt, dependencyN })
  return forecastAt
}

const own = completion(base)
const short = completion({ ...base, after: [fast.n] })
const both = { ...base, after: [fast.n, slow.n] }
const late = completion(both)
assert.ok(own < short && short < late)
check(both, short, slow.n)
check({ ...base, behind: [slow.n, fast.n] }, short, slow.n, snapshot([slow, fast]))
check({ ...both, behind: [slow.n, slow.n] }, short, slow.n)
check(both, late)
check(both, late - 1, slow.n)
check(both, short - 1) // Either prerequisite by itself would miss.
check(both, own - 1)
assert.equal(check({ ...both, anyway: true, behind: [slow.n] }, own - 1), own)
check(both, short, undefined, snapshot([{ ...fast, state: "posted" }, slow]))
check(both, short, slow.n, snapshot([{ ...slow, id: "foreign", project: "other" }, fast, slow]))

const busy: Quest = { ...base, id: "busy", n: 54, state: "working" }
const running: Task = {
  quest: busy.id, id: "run", n: 1, title: "", brief: "", after: [], tries: 1, state: "running",
  run: { started: step, server: "s", model: "m", link: "", thread: "t" },
}
const full = snapshot([fast, busy], {
  slots: 1, freeSlots: 0, openTasksByQuest: new Map([[busy.id, [running]]]),
})
const queued: Quest = { ...base, wait: { at: step, n: 1, cause: "room", key: "place" } }
const admitted = completion(queued, full)
assert.ok(admitted > short)
assert.equal(check({ ...queued, behind: [fast.n] }, own, undefined, full), admitted)
// Even removing the busy quest's own edge must leave its turn in the queue.
assert.ok(check({ ...queued, behind: [busy.n] }, own, undefined, full) > admitted)
check({ ...queued, behind: [busy.n] }, admitted, busy.n, full)

const held = { ...base, behind: [slow.n] }
for (const peer of [
  { ...slow, at: step + 1 }, { ...slow, project: "other" }, { ...slow, behind: [base.n] },
  { ...slow, ended: step }, { ...slow, small: true },
] satisfies Quest[]) {
  assert.equal(deadlineForecast(held, [], snapshot([base, peer]), opts), undefined)
}
for (const state of ["asking", "push?", "judging", "paused", "stuck"] as const) {
  assert.equal(deadlineForecast({ ...base, state }, [], map, opts), undefined)
  assert.equal(deadlineForecast(held, [], snapshot([{ ...slow, state }]), opts), undefined)
}
assert.equal(deadlineForecast(held, [], snapshot([slow, { ...slow, id: "duplicate" }]), opts), undefined)
assert.equal(deadlineForecast(held, [], snapshot([]), opts), undefined)
assert.equal(deadlineForecast({ ...held, behindOwner: [slow.n] }, [], map, opts), undefined)
assert.equal(deadlineForecast({ ...base, events: [
  { at: step, what: "waits", cause: "owner" },
  { at: opts.now + 1, what: "on" },
] }, [], map, opts), undefined)
assert.equal(deadlineForecast(base, [], snapshot([], { project: "other" }), opts), undefined)
assert.equal(deadlineForecast(base, [], {}, opts), undefined)
assert.equal(deadlineForecast(base, [], map, { ...opts, guest: true }), undefined)
assert.equal(deadlineForecast(base, [], map, { ...opts, archived: true }), undefined)
assert.equal(deadlineForecast({ ...base, deadline: null }, [], map, opts), undefined)
console.log("Deadline forecast matches ETA across parallel waits, queue admission and unavailable estimates")
