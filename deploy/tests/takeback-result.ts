/** What a quest says after it was taken back: a live page with a problem is said on the quest, as in the chat. */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Quest, Undo } from "../../src/types.ts"
import { undoView } from "../../src/undo-words.ts"
import { TakeBack } from "../../src/web/game/takeback.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const NOW = 1_800_000_000_000
const bad = "The live page has a problem now, so look at it."
const runs = "The version before runs again."
const comes = "The version before comes back now."

const taken = (over: Partial<Undo>): Undo => ({ state: "taken", at: 1, ...over })
const lines = (over: Partial<Undo>, live = true) => undoView({ n: 7, undo: taken(over) }, { live })!.lines
const same = (actual: string[], expected: string[], what: string) =>
  need(JSON.stringify(actual) === JSON.stringify(expected), `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)

const out = "It is not live any more.", data = "Data that was changed stays as it is."
same(lines({ seen: true, bad: true }), [out, bad, data], "seen with a problem")
same(lines({ seen: true }), [out, runs, data], "seen and well")
same(lines({}), [out, comes, data], "not seen")
for (const over of [{ seen: true, bad: true }, { seen: true }, {}]) same(lines(over, false), [out, data], `without a live page ${JSON.stringify(over)}`)

const q: Quest = {
  id: "q-tb-result",
  n: 7,
  project: "p-tb",
  title: "Made-up quest",
  goal: "A made-up change.",
  built: "A made-up change is there.",
  state: "stopped",
  round: 1,
  at: NOW - 3_600_000,
  ended: NOW - 60_000,
  undo: taken({ seen: true, bad: true, back: "made-up" }),
}
const page = renderToStaticMarkup(createElement(TakeBack, { q, live: true, canAct: true, tell: () => true }))
need(page.includes(bad), `The page of the quest does not say that the live page has a problem: ${page}`)
need(!page.includes(runs), `The page of the quest says that the version before runs again: ${page}`)

console.log("takeback-result passed: after taking back, the quest says what was found on the live page.")
