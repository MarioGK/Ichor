import assert from "node:assert/strict"
import type { Quest } from "../../src/types.ts"
import { worldModel } from "../../src/web/atlas/cities.ts"
import { cityCards } from "../../src/web/atlas/city-model.ts"
import { cityWaits } from "../../src/web/atlas/city-waits.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { counts } from "../../src/web/counts.ts"
import { NOW as now } from "../made-up.ts"
import { madeUpWorld } from "../made-up-worlds.ts"

const { project, leaders } = madeUpWorld({ cities: 2, quests: 0 })
project.id = "a/b"
for (const leader of leaders) leader.project = project.id
leaders[1]!.field = "Quest Page/東京 50%"
const here = leaders[0]!.id
const away = leaders[1]!.id
const plan = { summary: "Ready", tests: [], risks: [], assumed: [] }

function quest(n: number, changes: Partial<Quest> = {}): Quest {
  return {
    id: `q${n}`, n, project: project.id, hero: here, title: `Quest ${n}`, goal: "Build",
    state: "planning", round: 1, at: now, ...changes,
  }
}

const quests = [
  quest(1, { behind: [2, 2, 3], after: [3, 4, 4] }),
  quest(2, { title: "The Judge checks", anyway: true, behind: [3], after: [4] }),
  quest(3, { id: "q/3?#", hero: away }),
  quest(4, { hero: undefined }),
  quest(5, { state: "delivered", behind: [2] }),
  quest(6, { state: "stopped", after: [2] }),
  quest(7, { small: true, after: [2] }),
  quest(8, { state: "working", plan, after: [2] }),
  quest(9, { state: "working", plan, behind: [2], after: [4] }),
  quest(10, { behind: [10, 5, 6, 99], after: [7, 10, 11, 12] }),
  quest(11, { state: "stuck", pushed: now }),
  quest(13, { after: [2] }),
]

function snapshot(legacyCitadel = false) {
  const input = { project, quests, leaders, tasks: [], now }
  const { forProject, questGroup } = counts({ ...input, projects: [project] })
  const model = atlasModel({ ...input, messages: [], sending: [] })
  const world = worldModel({ ...input, model, scope: forProject(project.id) })
  if (legacyCitadel) {
    // Older maps kept unassigned work at the citadel. Verify those links independently.
    world.cities = world.cities.filter(c => !c.quests.includes("q4"))
    world.citadel.quests.push("q4")
  }
  const city = world.cities.find(c => c.key === "interface")!
  const byId = new Map(quests.map(q => [q.id, q]))
  // Simulate stale placement and another project's colliding quest numbers.
  city.quests.push("q6", "foreign2", "foreign12", "missing")
  for (const n of [2, 12]) byId.set(`foreign${n}`, quest(n, { id: `foreign${n}`, project: "elsewhere" }))
  for (const place of [...world.cities, world.citadel]) place.holds = []
  const cards = cityCards(city, byId, model.byId, questGroup, false, world)
  const legacy = cityCards(city, byId, model.byId, questGroup, false)
  assert.ok(legacy.every(card => card.waits === undefined))
  const waits = cityWaits(city, world, byId)
  for (const card of cards) assert.deepEqual(card.waits, waits.get(card.quest.id))
  return { waits, first: cards.find(card => card.quest.id === "q1")! }
}

const local = {
  id: "q2", n: 2, title: "The Angel checks", location: "Here in this city",
  href: "#w/a%2Fb/city/interface/q2", local: true,
}
const remote = {
  id: "q/3?#", n: 3, title: "Quest 3", location: "Quest Page/東京 50%",
  href: "#w/a%2Fb/city/quest%20page%2F%E6%9D%B1%E4%BA%AC%2050%25/q%2F3%3F%23", local: false,
}
const citadel = {
  id: "q4", n: 4, title: "Quest 4", location: "At the citadel",
  href: "#w/a%2Fb/citadel", local: false,
}
const outpost = { ...citadel, location: "Outpost Q4", href: "#w/a%2Fb/city/outpost%20q4/q4" }
assert.deepEqual(snapshot(true).first.waits, [local, remote, citadel])
const before = snapshot()
assert.deepEqual(before.first.waits, [local, remote, outpost])
assert.deepEqual(before.waits, new Map([
  ["q1", [local, remote, outpost]],
  ["q9", [local]],
  ["q13", [local]],
]))

quests.find(q => q.n === 4)!.hero = here
assert.deepEqual(snapshot().first.waits, [
  local, remote, { ...citadel, location: local.location, href: "#w/a%2Fb/city/interface/q4", local: true },
])
assert.deepEqual(before.first.waits, [local, remote, outpost])
console.log("City cards resolve current holds and pre-plan waits across cities, outposts and the citadel.")
