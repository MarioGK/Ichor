/** An older quest that did not load is never called gone, and History says when older quests did not come. */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { NOT_HERE } from "../../src/access.ts"
import { OlderQuests } from "../../src/web/game/history-older.tsx"
import { failureWords, NO_WORKSPACE } from "../../src/web/game/older-failure.ts"
import { LOOKUP_PAGES, lookUpQuest, type LookupSource } from "../../src/web/game/quest/older-lookup.ts"
import { QuestMissing } from "../../src/web/game/quest/missing.tsx"
import type { QuestLookup } from "../../src/web/game/quest/use-older-quest.ts"
import type { Answer } from "../../src/web/live.ts"

const ok: Answer = { ok: true }
const offline: Answer = { ok: false, why: "No connection.", offline: true }

/** Answers in order. `more` and `has` change with each question that was asked. */
function source(x: { one?: Answer; pages?: Answer[]; every?: Answer; more?: number[]; foundAfter?: number; goneAfter?: number }) {
  const asked: string[] = []
  const say = (what: string, a?: Answer) => async () => { asked.push(what); assert.ok(a, `unexpected ${what}`); return a }
  let page = 0
  const from: LookupSource = {
    has: () => x.foundAfter !== undefined && asked.length >= x.foundAfter,
    current: () => x.goneAfter === undefined || asked.length < x.goneAfter,
    ...(x.one && { one: say("one", x.one) }),
    more: () => x.more?.[Math.min(page, x.more.length - 1)] ?? 0,
    page: () => say("page", x.pages?.[page++])(),
    every: say("every", x.every),
  }
  return { asked, look: () => lookUpQuest(from) }
}
async function look(x: Parameters<typeof source>[0], result: unknown, asked: string[]) {
  const s = source(x)
  assert.deepEqual(await s.look(), result)
  assert.deepEqual(s.asked, asked)
}

// By ID: one question, and only an answer without the quest means that it is gone.
await look({ one: ok }, "missing", ["one"])
await look({ one: ok, foundAfter: 1 }, "found", ["one"])
await look({ one: offline }, { why: "No connection." }, ["one"])
await look({ one: { ok: false, why: NO_WORKSPACE } }, { why: NO_WORKSPACE }, ["one"])
await look({ one: offline, foundAfter: 1 }, "found", ["one"])
await look({ foundAfter: 0 }, "found", [])
// Another quest, person or connection took its place: the answer counts for nothing.
await look({ one: ok, goneAfter: 1 }, undefined, ["one"])
await look({ pages: [ok, ok], more: [9, 5, 1], goneAfter: 1 }, undefined, ["page"])

// By number: a failed page is no proof, and neither is the last page.
await look({ pages: [ok, offline], more: [400, 200] }, { why: "No connection." }, ["page", "page"])
await look({ pages: [ok, ok], more: [400, 200, 0], foundAfter: 2 }, "found", ["page", "page"])
await look({ pages: [ok, ok], more: [400, 200, 0], every: ok }, "missing", ["page", "page", "every"])
await look({ pages: [ok], more: [9, 0], every: ok, foundAfter: 2 }, "found", ["page", "every"])
await look({ more: [0], every: offline }, { why: "No connection." }, ["every"])
// It ends, also when the number of older quests stands still or never reaches zero.
await look({ pages: [ok], more: [9, 9], every: ok }, "missing", ["page", "every"])
await look({ pages: Array(99).fill(ok), more: Array.from({ length: 99 }, (_, i) => 999 - i), every: ok }, "missing", [...Array(LOOKUP_PAGES).fill("page"), "every"])

assert.equal(NO_WORKSPACE, NOT_HERE)
assert.equal(failureWords({ why: NOT_HERE }, true, ""), "You may not have access to this workspace any more.")
assert.equal(failureWords({ why: "Ichor does not answer." }, false, "This device is offline."), "This device is offline.")

const missing = (lookup?: QuestLookup) => renderToStaticMarkup(createElement(QuestMissing, { lookup, backLabel: "Back to the quest board", onBack() {} }))
const retry = () => {}
assert.match(missing(), /This quest is gone.*Back to the quest board/s)
assert.match(missing({ state: "missing" }), /This quest is gone/)
for (const lookup of [
  { state: "loading", again: false }, { state: "loading", again: true },
  { state: "failed", why: "This device is offline.", connected: false, retry },
  { state: "failed", why: "Ichor does not answer.", connected: true, retry },
] satisfies QuestLookup[]) {
  const html = missing(lookup)
  assert.doesNotMatch(html, /gone|removed/, JSON.stringify(lookup))
  assert.equal(html.includes("could not be loaded") && html.includes("Try again"), lookup.state === "failed")
}

const older = (x: object) => renderToStaticMarkup(createElement(OlderQuests, { more: 40, onLoad() {}, ...x }))
assert.match(older({}), /Load older quests \(40 more\).*Load all \(40\)/s)
assert.doesNotMatch(older({}), /did not load/)
assert.match(older({ failed: { what: "page", why: "No connection to Ichor." } }), /did not load.*No connection to Ichor\..*Try again \(40 more\).*Load all \(40\)/s)
assert.match(older({ failed: { what: "all", why: "x" } }), /Load older quests \(40 more\).*Try again \(all 40\)/s)
assert.equal(older({ more: 0, failed: { what: "page", why: "x" } }), "")
console.log("PASS older quest lookups and History paging: failures can be tried again, only a confirmed absence is gone")
