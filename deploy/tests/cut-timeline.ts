import { deepStrictEqual, equal } from "node:assert/strict"
import { buildTimeline, matchesTimeline } from "../../src/quest-timeline.ts"
import type { Quest } from "../../src/types.ts"

const created = "Deferred to quest 189. Check the map."
const extended = "Deferred to quest 189. Check **chat** width.\nResume when: Quest 190 is live."
const fallback = "Deferred on this quest’s page. Check the footer.\nResume when: The phone is available."
const oldCut = "The rest becomes quest 189: Check the map."
const internal = "Deferred to quest 190. Internal test step."
const q: Quest = {
  id: "q188", n: 188, project: "p1", title: "Phone fixes", goal: "Check phone layout",
  state: "paused", round: 1, at: 100,
  events: [
    { at: 100, what: "posted" },
    { at: 110, what: "step", step: "cut" },
    { at: 120, what: "step", step: "cut", why: oldCut },
    { at: 130, what: "step", step: "cut", why: created },
    { at: 140, what: "step", step: "test", why: internal },
    { at: 150, what: "step", step: "cut", why: extended },
    { at: 150, what: "step", step: "cut", why: fallback },
    { at: 160, what: "paused" },
  ],
}

const { items } = buildTimeline(q, [], [], [])
deepStrictEqual(items.map(item => item.key), ["ev-0-100", "ev-3-130", "ev-5-150", "ev-6-150", "ev-7-160"])
const cuts = items.filter(item => item.kind === "step")
deepStrictEqual(cuts.map(item => item.why), [created, extended, fallback])
for (const item of cuts) {
  equal(item.text, "Work deferred")
  equal(item.whyPlain, true)
  equal(item.plainWhy, undefined)
}
for (const passage of [created, extended, fallback]) equal(matchesTimeline(passage, q, [], [], []), true)
for (const passage of [oldCut, internal]) equal(matchesTimeline(passage, q, [], [], []), false)
console.log("cut-timeline: creation, extension and page fallback appear once in order with literal prerequisites")
