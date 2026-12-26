import assert from "node:assert/strict"
import { worldModel } from "../../src/web/atlas/cities.ts"
import { cityCards, cityPath } from "../../src/web/atlas/city-model.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { escapeTarget, resolveView } from "../../src/web/atlas/route.ts"
import { counts } from "../../src/web/counts.ts"
import { parseRoute, resolveRouteName } from "../../src/web/routes.ts"
import { NOW as now } from "../made-up.ts"
import { madeUpWorld } from "../made-up-worlds.ts"

const { project, quests, leaders, tasks } = madeUpWorld({ cities: 1, quests: 40 })
const key = "quest page/東京 50% %2F"
const path = cityPath("a/b", key, "x?/#")
assert.equal(path, "w/a%2Fb/city/quest%20page%2F%E6%9D%B1%E4%BA%AC%2050%25%20%252F/x%3F%2F%23")
const marked = parseRoute("#" + path)
assert.deepEqual(marked, {
  name: "workspace-atlas", at: "w", id: "a/b", view: "city", cityKey: key,
  quest: "x?/#", matched: true, raw: path,
})
assert.equal(escapeTarget(marked, false, ""), "w/a%2Fb")
assert.equal(resolveRouteName(marked, false, { project: false }), "home")
assert.equal(resolveRouteName(marked, true, { project: true }), "home")
assert.equal(cityPath("p", "a b"), "w/p/city/a%20b")
assert.equal(parseRoute("w/p/city/a%20b").quest, "")
assert.equal(parseRoute("w/p/city/%ZZ/%").cityKey, "%ZZ")
assert.equal(parseRoute("w/p/city/%ZZ/%").quest, "%")
for (const bad of ["w//city/k", "w/p/city", "w/p/city//q", "w/p/city/k//q", "w/p/city/k/q/extra"]) {
  assert.equal(parseRoute(bad).matched, false, bad)
}
assert.equal(parseRoute("w/p/quest/city/note/a?b").target, "note/a?b")
assert.equal(parseRoute("w/p/chat/city").quest, "city")
assert.equal(parseRoute("folder/city/a%2Fb").id, "city/a/b")

const lastViews = new Map<string, string>()
function open(hash: string, guest = false) {
  const route = parseRoute(hash)
  return resolveView({ route, project: { ...project, id: route.id }, lastViews, guest, seen: true })
}
assert.equal(open(path, true).showAtlas, false)
assert.equal(lastViews.size, 0)
assert.equal(open("#" + path.replace("%2F", "%2f") + "?via=link").showAtlas, true)
assert.equal(lastViews.get("w/a/b"), path)
assert.equal(open("w/p/quest/q").backTo, "w/p")
open("w/p/city/engine")
const questPath = "w/a%2Fb/quest/another"
const view = open(questPath)
assert.equal(view.backTo, path)
assert.equal(view.backLabel, "Back to the city")
assert.equal(view.backShort, "City")
assert.equal(escapeTarget(parseRoute(questPath), view.questOpen, view.backTo), path)
assert.equal(open("w/p/quest/q").backTo, "w/p/city/engine")
open("w/p")
assert.equal(open("w/p/quest/q").backTo, "w/p")
assert.equal(escapeTarget(parseRoute("w/p"), false, ""), undefined)
open("w/p/board")
assert.equal(open("w/p/quest/q").backTo, "w/p/board")

const { questGroup, forProject } = counts({ projects: [project], quests, tasks, leaders, now })
const model = atlasModel({ project, quests, tasks, leaders, messages: [], sending: [], now })
const city = worldModel({ project, quests, leaders, model, scope: forProject(project.id), now }).cities[0]!
const byId = new Map(quests.map(q => [q.id, q]))
const cards = cityCards(city, byId, model.byId, questGroup, false)
assert.deepEqual(cards.map(c => c.quest.id), city.quests)
assert.deepEqual([...new Set(cards.map(c => c.group))], ["you", "run", "wait", "done"])
for (const card of cards) {
  assert.equal(card.group, questGroup.get(card.quest.id))
  assert.ok(card.status && card.eta)
  assert.doesNotMatch(card.status + " " + card.eta, /\bjudg(e|ing)\b/i)
  const detail = model.byId[card.quest.id]
  assert.ok(detail?.kind === "quest")
  assert.equal(card.status, detail.status.now)
  if (detail.eta) assert.equal(card.eta, detail.eta.text)
}
const old = cards.find(c => c.group === "done" && !city.holds.includes(c.quest.id))
assert.ok(old && old.quest.ended && old.quest.ended < now - 86_400_000)
assert.match(old.eta, /\d/)
const run = cards.find(c => c.group === "run")!.quest
const pair = { ...city, quests: [run.id, old.quest.id, "missing", "stopped"] }
byId.set("stopped", { ...run, id: "stopped", state: "stopped" })
byId.set(old.quest.id, { ...old.quest, ended: undefined })
const fallback = cityCards(pair, byId, {}, new Map(), false)
assert.deepEqual(fallback.map(c => c.group), ["wait", "done"])
assert.deepEqual(fallback.map(c => c.eta), ["Too early to say", "Delivery time unknown"])
assert.deepEqual(cityCards(pair, byId, {}, questGroup, true).map(c => c.group), ["wait", "done"])
const detail = model.byId[run.id]
assert.ok(detail?.kind === "quest")
const changed = { ...detail, status: { ...detail.status, now: "The Judge checks" } }
const first = cityCards(pair, byId, { [run.id]: changed }, new Map([[run.id, "you" as const]]), false)[0]!
assert.equal(first.group, "you")
assert.equal(first.status, "The Angel checks")
console.log("Atlas city links, access, Back, Escape and ordered cards including older deliveries passed.")
