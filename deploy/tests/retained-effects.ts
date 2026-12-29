import type { Quest } from "../../src/types.ts"
import type { LiveHello } from "../../src/web/live.ts"
/** The stage follows visible work, including a replaced card, without a scenery renderer. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { verifiedRelease } from "../effect-release-fixture.ts"
import { captionParts } from "../../src/web/effects/captions.ts"
import { MOMENT_FACTS, MOTION_FACTS } from "../../src/web/effects/catalogue.ts"
import { findPlace } from "../../src/web/effects/places.ts"
import { reducedMotion } from "../../src/web/effects/prefs.ts"
import { createReplay } from "../../src/web/effects/replay.ts"
import type { MomentDetail } from "../../src/web/effects/types.ts"

const web = import.meta.dir + "/../../src/web"
assert.doesNotMatch(JSON.stringify([MOMENT_FACTS, MOTION_FACTS]), /\bmap\b|citadel|journey/i)
assert.ok(MOMENT_FACTS.vein && MOTION_FACTS.some(f => f.look === "ignite"))
for (const file of ["map-place", "map-stage"]) assert.equal(await Bun.file(web + "/effects/" + file + ".ts").exists(), false, file)
for (const file of ["effects.tsx", "effects/stage.ts", "effects/places.ts", "effects/back.ts", "effects/caption-queue.ts",
  "effects/scenes.ts", "game/effects-page.tsx", "game/effects-page.css"]) {
  assert.doesNotMatch(await Bun.file(web + "/" + file).text(),
    /mapOpen|onMap\b|mapBox|map-stage|map-place|\.atlas-|data-(city|place|holds)|citadel|journey|fx-map/i, file)
}

class Rect {
  constructor(public left: number, public top: number, public width: number, public height: number) {}
  get right() { return this.left + this.width }
  get bottom() { return this.top + this.height }
}
const card = (surface: string, top: number) => ({
  surface, isConnected: true, matches: () => surface === "quest",
  querySelector: () => null, closest: () => null, getBoundingClientRect: () => new Rect(8, top, 344, 96),
})
const chat = card("chat", 50), board = card("board", 150), news = card("news", 250)
const quest = card("quest", 60), inbox = card("inbox", 90)
let rows = [card("offscreen", 900), chat], route = "chat", reduce = false
Object.assign(globalThis, {
  DOMRect: Rect, window: { visualViewport: { offsetLeft: 0, offsetTop: 0, width: 360, height: 740 } },
  matchMedia: () => Object.assign(new EventTarget(), { matches: reduce }),
  document: {
    querySelector: (s: string) => s === ".ib-page" ? inbox : null,
    querySelectorAll: (s: string) => s.startsWith('[data-quest="q7"]') ? rows
      : s === '[data-news-quest="q7"]' ? [news] : [],
  },
})
const detail: MomentDetail = { name: "judge", questId: "q7", questN: 7, questTitle: "Repair lamp" }
const target = findPlace(detail)
assert.equal(target?.find(), chat)
chat.isConnected = false
rows = [board]
assert.equal(target?.find(), board)
rows = []
assert.equal(findPlace(detail)?.find(), news)
rows = [quest]
assert.equal(findPlace(detail)?.find(), quest)
assert.equal(findPlace({ ...detail, questId: "missing" }), null)

mock.module("../../src/web/live.ts", () => ({ liveSnapshot: () => ({}), projectHeard: () => false, questHeard: () => undefined }))
mock.module("../../src/web/where.ts", () => ({ where: () => route }))
mock.module("../../src/web/routes.ts", () => ({ parseRoute: (at: string) => ({ at }) }))
const { inboxCandidate, inboxCaption } = await import("../../src/web/effects/inbox-routing.ts")
const back: MomentDetail = { ...detail, name: "back" }
assert.equal(inboxCandidate(back), false)
route = "inbox"
rows = [inbox]
assert.equal(findPlace(back)?.find(), inbox)
assert.equal(inboxCandidate(back), true)
assert.equal(inboxCaption(back).state, "Working")
assert.match(inboxCaption(back).caption, /Angel.*#7.*Repair lamp/)
assert.equal(inboxCandidate(detail), false)

const starts: string[] = []
const replay = createReplay(d => {
  const parts = captionParts(d)
  assert.match(parts.body, /#7.*Repair lamp/)
  starts.push(parts.heading + (reducedMotion() ? " still" : " moving"))
  return true
}, () => true)
replay.push(detail)
replay.push({ ...detail, name: "delivered" })
replay.push({ ...detail, questId: "another/7" })
assert.deepEqual(starts, [])
replay.resume()
assert.deepEqual(starts, ["Delivered moving"])
replay.pause()
reduce = true
let now = performance.now() + 750
Object.defineProperty(performance, "now", { configurable: true, value: () => now })
assert.equal(replay.pending(), 1)
replay.resume()
assert.deepEqual(starts, ["Delivered moving", "Angel review still"])
assert.equal(replay.pending(), 0)
console.log("Quest, chat, board, news and Inbox targets, Angel and delivery captions, paused replay and reduced motion")

// Exercise the actual effects entry point with fixture socket callbacks and a
// controlled stage. Advance the clock while paused so no wall-clock sleep is needed.
reduce = false
const win = new EventTarget()
const doc = Object.assign(new EventTarget(), {
  hidden: false, hasFocus: (): boolean => !doc.hidden, querySelector: (s: string) => s === ".app" ? {} : null,
})
Object.assign(globalThis, { window: win, document: doc, addEventListener: win.addEventListener.bind(win) })
const storage = new Map<string, string>()
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
} })
const quests = new Map<string, Quest>()
const receipts: number[] = [], played: MomentDetail[] = [], waiting: MomentDetail[] = []
const claims: string[] = []
let hello: ((h: LiveHello) => void) | undefined
let moment!: (m: MomentDetail) => void
let feast!: (n: number) => void
let blocked = false
const site = "https://example.invalid"
mock.module("../../src/web/live.ts", () => ({
  liveSnapshot: () => ({ me: { id: "fixture" } }), projectHeard: (id: string) => id === "a",
  projectLiveHeard: (id: string) => id === "a" ? site : undefined,
  questHeard: (id: string) => quests.get(id), questsHeard: () => quests.values(),
  currentFeast: () => undefined, onHello: (f: typeof hello) => { hello ??= f; return () => {} },
  onMoment: (f: typeof moment) => { moment = f }, onFeastUpdate: (f: typeof feast) => { feast = f },
  order: (name: string, data: { at: number }) => { assert.equal(name, "feast"); receipts.push(data.at) },
}))
mock.module("../../src/web/game/kit.tsx", () => ({ Button: () => null }))
mock.module("../../src/web/effects/back.ts", () => ({
  claimNews: (id: string) => claims.push(id), playWhenBack: () => {},
}))
mock.module("../../src/web/effects/caption-queue.ts", () => ({
  queueGodCaption: (m: MomentDetail) => m,
  mountCaptions: () => {}, captionMoment: () => assert.fail("missed caption bypassed replay"),
}))
mock.module("../../src/web/effects/stage.ts", () => ({
  takeWaiting: () => waiting.splice(0), cancelActive: () => {},
  triggerMoment: (m: MomentDetail) => waiting.push(m),
  playReplay: (m: MomentDetail) => {
    if (blocked) return false
    assert.ok(m.silent)
    played.push(m)
    return true
  },
}))
const effects = await import("../../src/web/effects.tsx")
function visibility(hidden: boolean) {
  doc.hidden = hidden
  doc.dispatchEvent(new Event("visibilitychange"))
  win.dispatchEvent(new Event(hidden ? "blur" : "focus"))
}
function put(id: string, state: Quest["state"], ended?: number, verified = state === "delivered") {
  const q: Quest = {
    id, state, ended, project: "a", n: 7, title: id, goal: id, events: [], round: 2, at: 1,
    ...(verified && ended !== undefined ? verifiedRelease(ended, site) : {}),
  }
  quests.set(id, q)
  return q
}
function deliver(id: string, ended: number) {
  put(id, "delivered", ended)
  moment({ name: "delivered", questId: id, project: "a", delivery: true, ended })
}
hello!({ reconnect: false, feast: undefined, delivered: [put("initial", "delivered", 10)], newlyDelivered: [] })
assert.deepEqual(receipts, [10])
deliver("loading", 90)
visibility(true)
put("loading", "paused")
moment({ name: "stuck", questId: "loading", captionOnly: true, stateLabel: "Paused" })
deliver("removed", 100)
quests.delete("removed")
deliver("remote", 30)
deliver("new", 60)
moment({ name: "streak", questId: "new", count: 3 })
deliver("older", 50)
feast(30)
await effects.loadStage()
assert.equal(played.length, 0)
visibility(false)
assert.deepEqual(played.map(m => m.stateLabel), ["Paused"])
assert.deepEqual(receipts, [10])
visibility(true)
now += 700
blocked = true
visibility(false)
assert.deepEqual(receipts, [10])
visibility(true)
blocked = false
visibility(false)
assert.deepEqual(receipts, [10, 60])
assert.deepEqual(JSON.parse(storage.get("effects-deferred:fixture")!), { through: 60, ended: { older: 50 } })
feast(60)
visibility(true)
now += 700
visibility(false)
assert.deepEqual(played.map(m => m.questId), ["loading", "new", "older"])
assert.deepEqual(receipts, [10, 60])
assert.equal(storage.has("effects-deferred:fixture"), false)
deliver("waiting", 70)
assert.equal(waiting.length, 1)
visibility(true)
put("reconnected", "working")
const previous = new Map(quests)
put("waiting", "judging")
const final = put("reconnected", "delivered", 80)
hello!({ reconnect: true, feast: 60, delivered: [final], newlyDelivered: [final], newlyLive: new Set([final.id]), previous })
assert.ok(claims.includes("waiting") && claims.includes("reconnected"))
for (let i = 0; i < 2; i++) {
  now += 700
  visibility(false)
  visibility(true)
}
assert.deepEqual(played.slice(3).map(m => [m.questId, m.name]), [["waiting", "judge"], ["reconnected", "delivered"]])
assert.equal(played.at(-1)?.impact?.confirmedLive, true, "reconnect must retain verified delivery for the stage")
assert.deepEqual(receipts, [10, 60, 80])
put("unverified", "working")
const beforeUnverified = new Map(quests)
const unverified = put("unverified", "delivered", 85, false)
hello!({ reconnect: true, feast: 80, delivered: [unverified], newlyDelivered: [unverified], previous: beforeUnverified })
now += 700
visibility(false)
visibility(true)
assert.equal(played.at(-1)?.questId, "unverified")
assert.equal(played.at(-1)?.impact?.confirmedLive, false, "unverified delivery without liveProof must not claim confirmedLive")
assert.deepEqual(receipts, [10, 60, 80, 85])

// A verified greeting cannot outlive the proof on the current quest.
put("changed", "working")
const beforeChange = new Map(quests)
const changed = put("changed", "delivered", 90)
hello!({ reconnect: true, feast: 85, delivered: [changed], newlyDelivered: [changed], newlyLive: new Set([changed.id]), previous: beforeChange })
put("changed", "delivered", 90, false)
now += 700
visibility(false)
visibility(true)
assert.equal(played.at(-1)?.questId, "changed")
assert.equal(played.at(-1)?.impact?.confirmedLive, false, "losing proof before replay must cancel Live")
assert.deepEqual(receipts, [10, 60, 80, 85, 90])
console.log("Silent replay, deferred and remote deliveries, discarded and retried launches, reconnect:", receipts)
