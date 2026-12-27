import assert from "node:assert/strict"
import type { Quest, Run } from "../../src/types.ts"
import { worldModel } from "../../src/web/atlas/cities.ts"
import { buildAtlasOverview } from "../../src/web/atlas/index.tsx"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { liveCounts } from "../../src/web/counts.ts"
import { liveSnapshot } from "../../src/web/live.ts"
import { leaders, project as base } from "../made-up.ts"

const now = new Date(2026, 5, 15, 12).getTime()
const minute = 60_000
function run(n: number): Run {
  return { server: "north", thread: String(n), link: "", model: "test", started: now - n * minute }
}

const project = { ...base, god: run(10) }
const small = leaders[0]!
const busy = leaders[1]!
const idle = leaders[2]!
function quest(n: number, state: Quest["state"], hero?: string): Quest {
  return {
    id: `q${n}`, n, project: project.id, hero, state, title: `Quest ${n}`, goal: "Ship it",
    at: now - 30 * minute, round: 1,
  }
}

// The small city's Angel started last. Quest 2 has its own settlement.
const quests: Quest[] = [
  { ...quest(1, "judging", small.id), judge: run(1) },
  { ...quest(2, "judging"), judge: run(2) },
  ...[3, 4, 5, 6, 7, 8, 9].map(n => ({ ...quest(n, "judging", busy.id), judge: run(n) })),
  { ...quest(10, "delivered", small.id), ended: now - 10 * minute },
  ...[15, 13, 11, 14, 12].map(n => ({ ...quest(n, "delivered", busy.id), ended: now - (n - 10) * minute })),
  { ...quest(16, "delivered", small.id), at: now - 90_000_000, ended: now - 86_400_000 },
  quest(17, "push?", busy.id),
  { ...quest(18, "judging", small.id), project: "elsewhere", judge: run(18) },
  { ...quest(19, "delivered", small.id), project: "elsewhere", ended: now },
  // The city stays on the map for 24 hours after its last work stops.
  { ...quest(20, "stopped", idle.id), ended: now - minute },
]
const live = { ...liveSnapshot(), project: [project], quest: quests, leader: leaders }
const input = { project, quests, leaders, tasks: [], messages: [], sending: [], now }
const scope = liveCounts(live, input.tasks, now).forProject(project.id)
const model = atlasModel(input)
const world = worldModel({ ...input, scope, model })
const city = world.cities.find(c => c.leaders.includes(small.id))
const empty = world.cities.find(c => c.leaders.includes(idle.id))
assert.ok(city && empty)
assert.deepEqual(empty.quests, [])

// Fix estimates independently of historical calibration, so quest number breaks equal estimates.
const byId = { ...model.byId }
for (const detail of Object.values(byId)) {
  if (detail.kind !== "quest" || detail.state !== "judging") continue
  const minutes = detail.n === 1 ? 15 : detail.n === 3 ? 2 : 5
  const middle = minutes * minute
  const short = `${minutes} min`
  byId[detail.id] = { ...detail, eta: { known: true, low: middle, middle, high: middle, short, text: short } }
}

const local = buildAtlasOverview(project, live, [], now, byId, city)
const panel = local.citadelOverview
assert.deepEqual(panel.now.map(({ key, who, does }) => [key, who, does]), [["angel:q1", "Angel · #1", "Quest 1"]])
assert.deepEqual(panel.nowQuestByKey, { "angel:q1": "q1" })
assert.deepEqual(panel.nowHrefByKey, {})
assert.deepEqual(panel.nextLive.map(q => [q.id, q.stateText, q.eta, q.etaMin]), [["q1", "Angel", "15 min", 15]])
assert.deepEqual(panel.liveToday, [
  { id: "q10", n: 10, title: "Quest 10", at: now - 10 * minute, href: "w/lantern/quest/q10" },
])

const vacant = buildAtlasOverview(project, live, [], now, byId, empty)
assert.deepEqual(vacant.citadelOverview.now, [])
assert.deepEqual(vacant.citadelOverview.nowQuestByKey, {})
assert.deepEqual(vacant.citadelOverview.nowHrefByKey, {})
assert.deepEqual(vacant.citadelOverview.nextLive, [])
assert.deepEqual(vacant.citadelOverview.liveToday, [])

const global = buildAtlasOverview(project, live, [], now, byId)
for (const result of [global, local, vacant]) {
  assert.deepEqual([result.runningCount, result.agentsCount, result.needsCount], [9, 10, 1])
}
const overview = global.citadelOverview
const workers = [9, 8, 7, 6, 5, 4, 3, 2, 1]
assert.deepEqual(overview.now.map(a => a.key), ["god:lantern", ...workers.map(n => `angel:q${n}`)])
assert.deepEqual(overview.nowQuestByKey, Object.fromEntries(workers.map(n => [`angel:q${n}`, `q${n}`])))
assert.deepEqual(overview.nowHrefByKey, { "god:lantern": "w/lantern/chat" })
assert.deepEqual(overview.nextLive.map(q => q.id), ["q3", "q9", "q8", "q7", "q6", "q5"])
assert.deepEqual(overview.liveToday.map(q => q.id), ["q11", "q12", "q13", "q14", "q15"])
console.log("Atlas city work, links, next and live today stay local beyond world limits. Empty city and world counts passed.")
