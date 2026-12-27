import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { placeWords, worldModel } from "../../src/web/atlas/cities.ts"
import { cityCards } from "../../src/web/atlas/city-model.ts"
import { CityContent, CityView } from "../../src/web/atlas/city-view.tsx"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { counts } from "../../src/web/counts.ts"
import { NOW } from "../made-up.ts"
import { madeUpWorld } from "../made-up-worlds.ts"

const name = "São Paulo / 東京 " + "Interface".repeat(12)
const title = "Read the entire quest name " + "withoutspaces".repeat(20)
const groups = ["you", "run", "wait", "done"] as const

function fixture(size: number) {
  const { project, leaders, quests, tasks } = madeUpWorld({ cities: 2, quests: size + 1 })
  leaders[0]!.field = name
  const foreign = quests[size]!
  for (const q of quests) q.hero = leaders[q === foreign ? 1 : 0]!.id
  if (size) quests[size - 1]!.title = title
  // No city exists for a Leader alone. A recently stopped quest keeps an empty city visible.
  else quests.push({
    id: "stopped", n: 2, project: project.id, hero: leaders[0]!.id, state: "stopped",
    title: "Stopped work", goal: "Stopped work", at: NOW - 60_000, ended: NOW, round: 1,
  })
  const input = { project, quests, tasks, leaders, now: NOW }
  const all = counts({ ...input, projects: [project], guest: false })
  const model = atlasModel({ ...input, messages: [], sending: [] })
  const world = worldModel({ ...input, model, scope: all.forProject(project.id) })
  const city = world.cities.find(c => c.name === name)!
  assert.ok(city)
  assert.equal(city.quests.length, size)
  assert.ok(world.cities.some(c => c.quests.includes(foreign.id)))
  const cards = cityCards(city, new Map(quests.map(q => [q.id, q])), model.byId, all.questGroup, false)
  const expected = groups.flatMap(group => city.quests.filter(id => all.questGroup.get(id) === group))
  assert.equal(new Set(expected).size, size)
  const visible = expected.filter(id => all.questGroup.get(id) !== "done")
  return { visible, props: { projectId: project.id, city, cards, hidden: false }, foreign, expected }
}

function rows(html: string) {
  return [...html.matchAll(/<a class="atlas-city-card"([^>]*)>([\s\S]*?)<\/a>/g)].map(match => ({
    id: match[1]!.match(/data-place="([^"]+)"/)?.[1],
    attrs: match[1]!,
    body: match[2]!,
  }))
}

function escaped(text: string) {
  return renderToStaticMarkup(createElement("span", null, text)).slice(6, -7)
}

for (const size of [0, 1, 40]) {
  const { props, expected, foreign, visible } = fixture(size)
  const { city, cards, projectId } = props
  const render = (deliveredOpen: boolean, marked?: string) => renderToStaticMarkup(createElement(CityContent, {
    ...props, deliveredOpen, marked, onToggleDelivered() {},
  }))
  const closed = render(false)
  const opened = render(true)
  assert.ok(closed.includes(`<h1>${name}</h1>`))
  assert.ok(closed.includes(escaped(placeWords(city))))
  assert.ok(closed.includes(`class="atlas-city-back" href="#w/${projectId}"`))
  assert.equal(closed.includes("No quests here yet."), size === 0)
  assert.deepEqual(rows(closed).map(r => r.id), visible)
  assert.deepEqual(rows(opened).map(r => r.id), expected)
  assert.ok(!opened.includes(`data-place="${foreign.id}"`))
  assert.doesNotMatch(opened, /\bjudge\b/i)
  if (size) assert.ok(opened.includes(`<strong class="atlas-city-title">${title}</strong>`))
  for (const row of rows(opened)) {
    const card = cards.find(c => c.quest.id === row.id)!
    assert.ok(row.attrs.includes(`href="#w/${projectId}/quest/${row.id}"`))
    assert.ok(row.attrs.includes(`aria-label="${escaped(card.quest.title)}. `))
    assert.ok(row.attrs.includes(`data-group="${card.group}"`))
    assert.ok(row.body.includes("atlas-sheet-sigil"))
    assert.ok(card.status && row.body.includes(escaped(card.status)))
    assert.ok(card.eta && row.body.includes(escaped(card.eta)))
  }

  if (size !== 40) {
    assert.ok(!closed.includes("atlas-city-delivered"))
    continue
  }
  for (const label of ["Needs you", "Running", "Waiting", "Delivered"]) {
    assert.ok(opened.includes(`<ul class="atlas-city-list" role="list" aria-label="${label}">`))
    if (label !== "Delivered") assert.ok(closed.includes(`<h2>${label}</h2>`))
  }
  assert.equal((closed.match(/class="atlas-city-delivered"/g) ?? []).length, 1)
  assert.ok(closed.includes(`${city.delivered} delivered`))
  assert.match(closed, /aria-expanded="false"/)
  assert.doesNotMatch(closed, /aria-label="Delivered"/)
  assert.match(opened, /aria-expanded="true"/)
  const delivered = cards.find(c => c.group === "done")!.quest.id
  const entry = (marked: string) => renderToStaticMarkup(createElement(CityView, { ...props, marked }))
  const active = visible[0]!
  assert.deepEqual(rows(entry(active)).filter(r => r.attrs.includes('aria-current="location"')).map(r => r.id), [active])
  const markedRows = rows(entry(delivered))
  assert.deepEqual(markedRows.map(r => r.id), expected)
  assert.deepEqual(markedRows.filter(r => r.attrs.includes('aria-current="location"')).map(r => r.id), [delivered])
  for (const id of [foreign.id, "missing"]) {
    const html = entry(id)
    assert.deepEqual(rows(html).map(r => r.id), visible)
    assert.doesNotMatch(html, /aria-current="location"/)
  }
}

const missing = renderToStaticMarkup(createElement(CityContent, {
  ...fixture(1).props, city: undefined, deliveredOpen: false, onToggleDelivered() {},
}))
assert.match(missing, /<h1>City not found<\/h1>/)
assert.match(missing, /href="#w\/lantern"/)
assert.doesNotMatch(missing, /No quests here yet/)
assert.deepEqual(rows(missing), [])
console.log("City lists of 0, 1 and 40 quests, links, delivery disclosure, marks and missing city passed")
