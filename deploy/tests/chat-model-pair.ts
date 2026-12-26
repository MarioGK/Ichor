import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatModels, type ChatModelsProps } from "../../src/web/model-places.tsx"
import { forge, lantern, list } from "../fixtures/chat-model-data.ts"

const catalog = { ...list, list, loading: false, refreshing: false, error: "" }
const pair = [forge, lantern]
const render = (props: ChatModelsProps) =>
  renderToStaticMarkup(createElement(ChatModels, { owner: true, catalog, ...props }))

const html = render({ project: lantern, gods: pair })
assert.equal(html.match(/class="mp-head-models"/g)?.length, 1)
assert.match(html, /data-multiple/)
const columns = html.split('<div class="mp-head-god">').slice(1)
assert.equal(columns.length, 2)
for (const [index, name, model] of [
  [0, "Forge", "Claude Opus 5.6, medium"],
  [1, "Lantern", "Gemini Neon, high"],
] as const) {
  const column = columns[index]!
  assert.ok(column.includes(`<strong>${name}</strong>`), column)
  assert.ok(column.includes(`aria-label="Model of the God of ${name}: ${model}"`), column)
  assert.ok(column.includes(`<span class="mp-trigger-val">${model}</span>`), column)
  assert.match(column, /aria-haspopup="dialog"/)
}

const archived = render({ gods: [{ ...forge, archived: 1 }, lantern] })
assert.match(archived, /mp-head-val">Claude Opus 5.6, medium</)
assert.equal(archived.match(/<button/g)?.length, 1)
assert.match(archived, /aria-label="Model of the God of Lantern:/)

const god = { server: "north", thread: "one", link: "", started: 1, model: lantern.models.god }
const reading = render({ gods: [{ ...forge, god }, lantern], defaultOpen: true })
const notice = "The answer under way still comes from Gemini Neon, high."
assert.ok(reading.includes(notice))
assert.ok(reading.indexOf(notice) < reading.indexOf("<strong>Lantern</strong>"))
assert.equal(reading.split(notice).length, 2)

assert.equal(render({ gods: pair, owner: false }), "")
const single = render({ project: forge })
assert.doesNotMatch(single, /data-multiple|mp-head-god/)
assert.match(single, /mp-trigger-val">Claude Opus 5.6, medium</)
assert.equal(render({ gods: [forge] }), single)
assert.equal(render({ project: forge, gods: [] }), single)
console.log("Forge and Lantern have separate named model triggers, notices and archive states. Guest and single views pass.")
