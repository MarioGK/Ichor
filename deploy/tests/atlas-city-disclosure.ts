import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { City } from "../../src/web/atlas/cities.ts"
import { toggleWaits, waitingSource } from "../../src/web/atlas/city-disclosure.tsx"
import type { CityCard } from "../../src/web/atlas/city-model.ts"
import { CityContent, waitLinesFor } from "../../src/web/atlas/city-view.tsx"
import { madeUpWorld } from "../made-up-worlds.ts"

const { project, quests } = madeUpWorld({ cities: 1, quests: 4 })
const base = `#w/${project.id}`
const local = { id: "here", n: 7, title: "Local job", location: "Here in Interface",
  href: `${base}/city/interface/here`, local: true }
const foreign = { id: "away", n: 8, title: "Across " + "town".repeat(40), location: "Quest page",
  href: `${base}/city/quest%20page/away`, local: false }
const citadel = { id: "new", n: 9, title: "New idea", location: "At the citadel",
  href: `${base}/citadel`, local: false }

function card(index: number, id: string, group: CityCard["group"], waits?: CityCard["waits"]): CityCard {
  return { quest: { ...quests[index]!, id, title: id }, group, waits, status: "Planning", eta: "Soon" }
}

const cards = [
  card(0, "mixed", "you", [foreign, local, citadel]),
  card(1, "here", "run", []),
  card(2, "remote", "wait", [citadel]),
  card(3, "plain", "wait"),
]
const city: City = {
  id: "interface", key: "interface", name: "Interface", founder: "a", slot: 0, stage: 1,
  tone: "you", running: 1, needs: 1, waiting: 2, delivered: 0,
  leaders: [], quests: cards.map(card => card.quest.id), parties: [], holds: [],
}
let openId: string | undefined
function render(rows = cards) {
  return renderToStaticMarkup(createElement(CityContent, {
    projectId: project.id, city, cards: rows, hidden: false, deliveredOpen: false,
    onToggleDelivered() {}, openId,
  }))
}

const closed = render()
assert.match(closed, /class="atlas-city-scroll"><div class="atlas-city-body">/)
assert.equal(closed.match(/<button /g)?.length, 2)
assert.equal(closed.match(/aria-expanded="false"/g)?.length, 2)
assert.doesNotMatch(closed, /aria-expanded="true"|atlas-city-wait-lines|href="[^"]*citadel"/)
assert.equal(waitLinesFor(cards, openId), undefined)
for (const [id, count] of [["mixed", 3], ["remote", 1]] as const) {
  const row = closed.split(`<li><a class="atlas-city-card" data-place="${id}"`)[1]!.split("</li>")[0]!
  const [anchor, rest] = row.split("</a>")
  assert.ok(anchor!.includes(`href="${base}/quest/${id}"`))
  assert.doesNotMatch(anchor!, /<button/)
  assert.ok(rest!.startsWith(`<button type="button" class="atlas-wait-toggle" aria-expanded="false" aria-controls="city-waits-${id}">`))
  assert.ok(rest!.includes(`Waits for ${count}</button><ul class="atlas-waits" id="city-waits-${id}" role="list" aria-label="${id} waits for" hidden=""></ul>`))
}

openId = toggleWaits(openId, "mixed")
const mixed = render()
assert.equal(mixed.match(/aria-expanded="true"/g)?.length, 1)
assert.match(mixed, /aria-expanded="true" aria-controls="city-waits-mixed"/)
assert.match(mixed, /id="city-waits-mixed" role="list" aria-label="mixed waits for"><li>/)
for (const wait of [local, foreign, citadel]) {
  assert.ok(mixed.includes(`<li><a href="${wait.href}"><span>#${wait.n} ${wait.title}</span><span>${wait.location}</span></a></li>`))
}
assert.deepEqual(waitLinesFor(cards, openId), { sourceId: "mixed", targetIds: ["here"] })

openId = toggleWaits(openId, "remote")
const remote = render()
assert.equal(remote.match(/aria-expanded="true"/g)?.length, 1)
assert.match(remote, /aria-expanded="true" aria-controls="city-waits-remote"/)
assert.match(remote, /aria-label="mixed waits for" hidden=""/)
assert.ok(remote.includes(`href="${base}/citadel"`))
assert.doesNotMatch(remote, /atlas-city-wait-lines|quest%20page/)
assert.equal(waitLinesFor(cards, openId), undefined)

const cleared = cards.map(card => card.quest.id === "remote" ? { ...card, waits: [] } : card)
assert.equal(waitingSource(cleared, openId), undefined)
assert.equal(waitingSource([], openId), undefined)
assert.doesNotMatch(render(cleared), /aria-expanded="true"|city-waits-remote/)
openId = toggleWaits(openId, "remote")
assert.equal(openId, undefined)
assert.equal(render(), closed)
console.log("City wait buttons, named lists, local lines, destinations, switching and clearing passed")
