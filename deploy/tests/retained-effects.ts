/** The stage follows visible work, including a replaced card, without a scenery renderer. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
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
  matchMedia: () => ({ matches: reduce }),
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
assert.deepEqual(starts, [])
replay.resume()
assert.deepEqual(starts, ["Angel review moving"])
replay.pause()
reduce = true
await Bun.sleep(750)
assert.equal(replay.pending(), 1)
replay.resume()
assert.deepEqual(starts, ["Angel review moving", "Delivered still"])
assert.equal(replay.pending(), 0)
console.log("Quest, chat, board, news and Inbox targets, Angel and delivery captions, paused replay and reduced motion")
