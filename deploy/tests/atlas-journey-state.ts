import assert from "node:assert/strict"
import type { Quest } from "../../src/types.ts"
import { worldModel } from "../../src/web/atlas/cities.ts"
import type { JourneyState } from "../../src/web/atlas/journey-state.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { counts } from "../../src/web/counts.ts"
import { madeUpWorld } from "../made-up-worlds.ts"
import { NOW } from "../made-up.ts"

const data = madeUpWorld({ cities: 1, quests: 0 })
function quest(n: number, extra: Partial<Quest> = {}): Quest {
  return { id: `q${n}`, n, project: data.project.id, title: "Interface", goal: "", at: NOW - 5000,
    hero: data.leaders[0]!.id, state: "working", round: 1, ...extra }
}

function world(quests: Quest[], missing?: string) {
  const input = { ...data, quests, messages: [], now: NOW }
  const scope = counts({ ...input, projects: [data.project] }).forProject(data.project.id)
  const model = atlasModel({ ...input, sending: [] })
  if (missing) delete model.byId[missing]
  return worldModel({ ...input, scope, model })
}

const posted = quest(1, { state: "posted", hero: undefined })
const work = quest(2)
const sibling = quest(3)
const finished = quest(2, { state: "delivered", ended: NOW })
const older = quest(4, { state: "delivered", ended: NOW - 100 })
const hidden = quest(5)
const initial = world([posted, work, sibling, quest(6, { project: "away" }), quest(7, { state: "stopped" }), hidden], hidden.id)
assert.ok(initial.journeys?.has(posted.id), "A visible posted quest must have a journey before Leader assignment")
assert.deepEqual([...initial.journeys.keys()].sort(), ["q1", "q2", "q3"])
const start = initial.journeys.get(posted.id)!
assert.equal(start.cityId, "citadel")
assert.equal(start.party.hero, "Unassigned")
assert.deepEqual(start.party.workers, [])
assert.equal(start.party.progress, .02)
const { journeyState } = await import("../../src/web/atlas/journey-state.ts")
assert.equal(journeyState(posted, start.party.progress).checkpoint, 0)
const together = world([older, sibling, finished])
assert.deepEqual([...together.journeys.keys()].sort(), ["q2", "q3"])
assert.equal(together.journeys.get(work.id)!.quest, finished)
assert.equal(together.journeys.get(work.id)!.cityId, together.journeys.get(sibling.id)!.cityId)
assert.equal(together.cities[0]!.party, together.journeys.get(sibling.id)!.party)
assert.deepEqual(together.cities[0]!.parties.map(p => p.id), [sibling.id])
assert.equal(world([quest(8, { state: "delivered", ended: NOW - 86_400_000, at: NOW - 90_000_000 })]).journeys.size, 0)

function step(q: Quest, progress: number, leg: JourneyState["leg"], previous?: JourneyState) {
  const result = journeyState(q, progress, previous)
  assert.equal(result.leg, leg)
  assert.equal(result.confirmed, q.state === "delivered")
  assert.deepEqual(journeyState(q, progress, result), result, "a repeated snapshot cannot move the party")
  return result
}

const built = step(work, .52, "outbound")
assert.equal(step(work, .2, "outbound", built).checkpoint, built.checkpoint)
assert.ok(step(work, .2, "outbound").checkpoint < built.checkpoint)
assert.ok(step(quest(2, { round: 2 }), .2, "outbound", built).checkpoint < built.checkpoint)
for (const q of [
  quest(2, { state: "paused", before: "working" }), quest(2, { behind: [1] }),
  quest(2, { events: [{ what: "waits", at: 1, cause: "room" }] }),
  quest(2, { questions: [{ id: "ask", n: 1, who: "task", thread: "", server: "", at: 1,
    parts: [], about: "other", kind: "asked", state: "open" }] }),
]) assert.deepEqual(step(q, .7, "outbound", built), { ...built, held: true })

const direct = step(quest(2, { state: "judging" }), .8, "review", built)
const sending = step(quest(2, { state: "pushing" }), .92, "home", direct)
assert.equal(step(finished, 1, "home", sending).checkpoint, 1)

const review = step(quest(2, { state: "judging" }), .8, "review", built)
const findings: Quest["findings"] = [{ n: 1, open: true, text: "Fix", weight: "must", rounds: [1] }]
const back = { what: "back", at: 2, n: 1 } as const
const repair = quest(2, { round: 2, events: [back] })
const returned = step(repair, .4, "repair", review)
assert.deepEqual(step(repair, .4, "repair"), returned)
step({ ...repair, findings }, .6, "repair", returned)
const retry = quest(2, { round: 2, state: "judging", findings, events: [back] })
const renewed = step(retry, .8, "review", returned)
assert.deepEqual(step({ ...retry, state: "paused", before: "judging" }, .8, "review"), { ...renewed, held: true })
step({ ...repair, round: 3 }, .3, "outbound")
const proofs: Quest["proofs"] = [{ id: "bad", state: "bad", what: { run: "check" } }]
step({ ...retry, proofs }, .8, "repair")
const pass = { what: "passed", at: 3, n: 2 } as const
const passed = step({ ...retry, proofs, events: [back, pass] }, .8, "home", renewed)
step({ ...retry, events: [{ ...pass, n: 1 }] }, .8, "review")
step({ ...retry, events: [pass, { what: "judge", at: 4, n: 2 }] }, .8, "review")
assert.ok(passed.held && passed.checkpoint < 1)
const wait = step(quest(2, { state: "push?", round: 2 }), .88, "home", passed)
assert.ok(wait.held && wait.checkpoint === passed.checkpoint)
const push = step(quest(2, { state: "pushing", round: 2 }), .92, "home", wait)
const live = step(quest(2, { state: "going", round: 2 }), .96, "home", push)
assert.ok(push.checkpoint < live.checkpoint && live.checkpoint < 1)
for (const cause of ["send", "live", "error"] as const) {
  const blocked = quest(2, { state: "stuck", round: 2, proofs, pushed: cause === "send" ? undefined : 4,
    events: [{ what: "stuck", at: 5, cause }] })
  const checkpoint = cause === "send" ? push : live
  assert.deepEqual(step(blocked, 1, "home"), { ...checkpoint, held: true })
}
assert.equal(step({ ...finished, round: 2 }, 1, "home", live).checkpoint, 1)
assert.equal(step(sibling, .4, "outbound").confirmed, false)
console.log("Independent Citadel starts, holds, repairs, renewed review, release failures and confirmed return")
