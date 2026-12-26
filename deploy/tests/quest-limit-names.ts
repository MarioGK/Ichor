/** Server-free regression for the board, quest moves and open Other models selector. */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { say } from "../../src/status.ts"
import type { Quest } from "../../src/types.ts"
import { QuestCardView, questToGlance } from "../../src/web/game/board.tsx"
import { QuestLineView } from "../../src/web/game/chat.tsx"
import { modelFromMove } from "../../src/web/game/glance.ts"
import { LimitModels } from "../../src/web/model-places.tsx"
import type { CatalogModel, ModelsHook } from "../../src/web/models.tsx"

const now = 1_800_000_000_000
const neon = "antigravity/gemini-4-neon:high"
const alias = "second/internal-42:medium"
const limited = { model: "first/internal-42:high", until: now + 60_000 }
const row = (key: string, name: string): CatalogModel => ({
  key, name, maker: "Example", star: false, levels: ["medium", "high"], servers: [{ id: "a", can: true }],
})
const models = [
  row("first/internal-42", "Limited twin"),
  row("second/internal-42", "Orchid Plus"),
  row("antigravity/gemini-4-neon", "Gemini Neon"),
]

function waiting(raw: string): Quest {
  return {
    id: "limit", n: 1, project: "test", title: "Choose a model", goal: "Continue work",
    at: now - 60_000, state: "working", round: 1,
    wants: { tier: "party", model: limited.model, models: [limited, { model: raw }] },
  }
}

function checkChoice(q: Quest, raw: string, name: string, modelNames?: CatalogModel[]) {
  const catalog: ModelsHook = {
    models: modelNames ?? [], list: undefined, servers: [], at: now, loading: false, refreshing: false, error: "",
  }
  const selector = renderToStaticMarkup(createElement(LimitModels, {
    q, catalog, now, hasMain: true, defaultOpen: true,
  }))
  assert.ok(selector.includes(`class="mp-name">${name}<`), `Missing selector row for ${name}`)

  const status = say(q, [], { now, modelNames })
  assert.deepEqual(status.act, { what: "model", text: raw, label: `Use ${name}` })
  assert.equal(status.you, `Choose a model to continue, or press Use ${name}.`)
  const view = questToGlance(q, [], { now, owner: true, modelNames })
  assert.deepEqual(view.status.act, status.act)
  const move = view.glance.you?.moves.find(m => m.main)
  assert.ok(move)
  assert.equal(move.say, name)
  assert.equal(move.id, `model:${raw}`)
  assert.equal(modelFromMove(move.id), raw)

  const card = renderToStaticMarkup(createElement(QuestCardView, {
    q, tasks: [], owner: true, now, modelNames, tell: () => true,
  }))
  assert.ok(card.includes(`class="gb-status-you">${status.you}<`))
  const button = card.match(/<button[^>]*data-main-button=""[^>]*>(.*?)<\/button>/s)?.[1]
  assert.ok(button?.includes(`class="gk-btn-label">Use ${name}<`))
  console.log(`Selector and move: ${name}. Card: ${status.you} Choice: ${raw}`)
}

const q = waiting(neon)
checkChoice(q, neon, "Gemini Neon")
checkChoice(q, neon, "Gemini Neon", models)
const other = waiting(alias)
// Same quest object and clock bucket before and after the catalog arrives.
checkChoice(other, alias, "Internal 42")
checkChoice(other, alias, "Orchid Plus", models)

const chat = renderToStaticMarkup(createElement(QuestLineView, {
  q, tasks: [], owner: true, now, tell: () => true,
}))
assert.ok(chat.includes('class="gchat-qcard-you">Choose a model to continue, or press Use Gemini Neon.<'))
assert.ok(chat.includes('class="gk-btn-label">Use Gemini Neon<'))

const blocked: Quest = { ...q, wants: { ...q.wants!, models: [limited] } }
const restricted: Quest = { ...q, may: [] }
for (const [quest, owner] of [[blocked, true], [q, false], [restricted, true]] as const) {
  const { status, glance } = questToGlance(quest, [], { now, owner, modelNames: models })
  assert.equal(status.act, undefined)
  assert.equal(status.needs, false)
  assert.equal(glance.you, undefined)
}
assert.equal(say(blocked).group, "wait")
assert.equal(modelFromMove("pause"), undefined)
const long = say(q, [], { modelNames: [row("antigravity/gemini-4-neon", "Long ".repeat(80))] })
assert.ok(long.act && long.act.label.length <= 44 && long.you.includes(long.act.label) && long.you.length <= 160)
console.log("All limited, guest and restricted member have no action. Long names stay bounded.")
