/**
 * A quest that was taken back: its minutes end when it went live, its date is the day it was taken back.
 * Pure: no server and no browser.
 */
import * as clock from "../../src/clock.ts"
import { history, past, PARTS } from "../../src/history.ts"
import type { Happened, Quest } from "../../src/types.ts"
import type { State } from "../../src/web/live.ts"
import { buildTimeline } from "../../src/web/game/quest.tsx"
import { buildLocalEntries } from "../../src/web/game/search.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const M = 60_000, DAY = 24 * 60 * M
const T0 = Date.parse("2026-06-01T10:00:00Z")
const min = (n: number) => T0 + n * M
const LIVE = min(40), BACK = LIVE + 3 * DAY

const events: Happened[] = [
  { at: min(0), what: "posted" },
  { at: min(1), what: "leader", server: "north" },
  { at: min(8), what: "planned" },
  { at: min(9), what: "begun", n: 1, server: "north" },
  { at: min(25), what: "done", n: 1 },
  { at: min(26), what: "judge", server: "north" },
  { at: min(35), what: "passed" },
  { at: min(35), what: "pushing" },
  { at: LIVE, what: "delivered" },
  { at: BACK, what: "stopped", why: "Taken back." },
]

const taken: Quest = {
  id: "q1", n: 1, project: "p1", title: "Zulu", goal: "Write zulu", state: "stopped", round: 1,
  at: min(0), ended: LIVE, events, undo: { state: "taken", at: BACK },
}

// The history comes first: on old code this fails on a wrong day, not on a missing export.
const row = past(taken, [], BACK + DAY)
need(row.ended === BACK, `The date must be the day it was taken back, got ${row.ended === undefined ? "none" : new Date(row.ended).toISOString()}`)
need(row.takenBack, "It must say that it was taken back.")
need(Math.abs(row.minutes - 40) < 1e-6, `40 minutes to go live, got ${row.minutes}`)
const sum = PARTS.reduce((all, p) => all + row.parts[p], 0)
need(Math.abs(sum - 40) < 1e-6, `The parts must add up to 40, got ${sum}`)
need(row.runs.length > 0 && row.runs.every(r => r.ended === undefined || r.ended <= LIVE), `No run may end after minute 40: ${JSON.stringify(row.runs)}`)

// A stored run that was only closed when it was taken back is cut where the quest went live.
const late = past({ ...taken, events: [], judge: { server: "north", thread: "th", link: "", model: "claude/opus:high", started: min(26), ended: BACK } }, [], BACK)
need(late.runs.length === 1 && late.runs[0]!.ended === LIVE, `The run must be cut at minute 40: ${JSON.stringify(late.runs)}`)

// The order of the list goes by the day it was over.
const between: Quest = { id: "q2", n: 2, project: "p1", title: "Yankee", goal: "Write yankee", state: "delivered", round: 1, at: min(0), ended: T0 + 2 * DAY }
const order = history([between, taken], [], "p1", BACK + DAY).quests.map(q => q.n).join()
need(order === "1,2", `The quest taken back on day three must stand first, got ${order}`)

// Taken back before this change: `ended` is the time of taking back, and the minutes stay as they were.
const old = past({ ...taken, ended: BACK }, [], BACK + DAY)
need(old.ended === BACK && Math.abs(old.minutes - (BACK - T0) / M) < 1e-6, `An old one keeps its minutes, got ${old.minutes}`)

const again: Happened[] = [...events, { at: BACK + M, what: "stopped", why: "Taken back." }]
need(clock.overAt({ ...taken, events: again }) === BACK + M, "The last stopped event wins.")
need(clock.overAt({ ...taken, events: undefined }) === BACK, "Without events it is undo.at.")
need(clock.overAt({ ...taken, undo: { state: "bringing", at: BACK + DAY } }) === BACK, "A later undo.at must not move the day.")
need(clock.overAt({ ...taken, state: "delivered" }) === LIVE, "A delivered quest was over when it went live.")
need(clock.overAt({ ...taken, undo: undefined }) === LIVE, "A stopped quest that was not taken back keeps ended.")

const live = {
  state: "open", me: { id: "u1", name: "Owner", email: "owner@example.com", role: "owner", at: T0 },
  project: [{ id: "p1", name: "Lantern" }], quest: [taken], leader: [], server: [], user: [], message: [],
} as unknown as State
const found = buildLocalEntries({ query: "zulu", live, searchAll: true, onNavigate: () => {}, onOrder: () => true })
  .find(e => e.id === "local:quest:q1")
need(found?.at === BACK, `The search must give the day of taking back, got ${found?.at}`)

const entry = buildTimeline({ ...taken, events: undefined }, [], [], []).items.find(i => i.text === "Taken back")
need(entry?.at === BACK, `The timeline must put "Taken back" at undo.at, got ${entry?.at}`)

console.log("OK: a quest that was taken back counts its minutes to live and carries the day of taking back.")
