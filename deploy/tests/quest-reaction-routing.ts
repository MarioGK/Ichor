/** Real stage and replay clocks with controlled React commits and renderer boundaries. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import type { MomentDetail } from "../../src/web/effects/types.ts"

const win = new EventTarget()
let route = "w/p/board", access = true
const q = { id: "one", project: "p", state: "planning" }
const node = (surface: string, area = 100) => ({
  surface, area, dataset: { quest: q.id, state: q.state } as Record<string, string>,
  hasAttribute: (key: string) => key === "data-reaction",
  closest: (selector: string) => selector === ".gb-root" && surface === "board" ? {} : null,
  matches: (selector: string) => selector === ".gq-page" && surface === "quest",
  querySelector: () => ({ area: 10, contains: () => true }), querySelectorAll: () => [{ area: 20, closest: () => null }],
  remove() {}, removeAttribute() {}, setAttribute() {},
})
type Node = ReturnType<typeof node>
let cards: Node[] = [], notice: Node | undefined
const frames: FrameRequestCallback[] = []
const doc = Object.assign(new EventTarget(), {
  hidden: false, hasFocus: (): boolean => !doc.hidden, documentElement: { dataset: {}, append() {} },
  createElement: () => node("host"),
  querySelectorAll: () => cards,
  querySelector: (s: string) => s === ".app" ? node("app") : s.startsWith("[data-effect-caption") ? notice : null,
})
Object.assign(globalThis, {
  window: win, document: doc, CSS: { escape: (id: string) => id },
  addEventListener: win.addEventListener.bind(win),
  requestAnimationFrame: (f: FrameRequestCallback) => frames.push(f),
})
mock.module("../../src/web/live.ts", () => ({
  leaderHeard: () => undefined, onLive: () => () => {},
  projectHeard: (id: string) => access && id === q.project,
  questHeard: (id: string) => id === q.id ? q : undefined,
  useLiveStore: { getState: () => ({ tasksByQuest: new Map() }) },
  liveSnapshot: () => ({ project: [{ id: q.project }] }),
}))
mock.module("../../src/web/where.ts", () => ({ where: () => route }))
const places = await import("../../src/web/effects/places.ts")
mock.module("../../src/web/effects/places.ts", () => ({
  ...places, visibleBox: (n?: Node) => n?.area ? { area: n.area, visible: { bottom: 800 } } : null,
  findPlace: () => assert.fail("generic fallback"),
}))
const starts: { d: MomentDetail; target: Node; notice: boolean; at: number }[] = []
let cancelled = 0, impacts = 0, sounds = 0
const captions: MomentDetail[] = []
const captionQueue = await import("../../src/web/effects/caption-queue.ts")
mock.module("../../src/web/effects/caption-queue.ts", () => ({
  ...captionQueue,
  captionMoment(d: MomentDetail) {
    if (!d.captionQueued) captions.push(d)
    return true
  },
}))
mock.module("../../src/web/effects/quest-reaction.ts", () => ({
  destinationReaction: () => "status",
  startQuestReaction(d: MomentDetail, target: Node, notice: boolean) {
    starts.push({ d, target, notice, at: performance.now() })
    return () => { cancelled++ }
  },
}))
const sound = await import("../../src/web/effects/sound.ts")
mock.module("../../src/web/effects/sound.ts", () => ({ ...sound, playMomentSound: () => { sounds++ } }))
const impact = await import("../../src/web/effects/impact.ts")
mock.module("../../src/web/effects/impact.ts", () => ({ ...impact, startImpact: () => { impacts++; return () => {} } }))
mock.module("../../src/web/effects/impact-detail.ts", () => ({ detailImpact: () => ({ index: 3 }) }))
const { triggerMoment, playReplay, cancelActive, engineStatus } = await import("../../src/web/effects/stage.ts")
const { createReplay } = await import("../../src/web/effects/replay.ts")
const { savePrefs } = await import("../../src/web/effects/prefs.ts")
const event = (): MomentDetail => ({ name: "taken", project: "p", questId: q.id, reaction: "planning", captionOnly: true })
const arrival: MomentDetail = { ...event(), name: "posted", reaction: "arrival", captionOnly: false }
const board = node("board"), chat = node("chat", 500)
triggerMoment(arrival)
triggerMoment(event())
assert.equal(starts.length, 0)
cards = [chat, board]
await Bun.sleep(90)
assert.equal(starts.length, 1)
assert.equal(starts[0]!.target, board)
assert.equal(starts[0]!.d.reaction, "arrival")
assert.equal(sounds, 1)
assert.equal(captions.length, 1)
// The first delivery writes this receipt synchronously, before the first frame.
savePrefs({ offered: true })
assert.equal(cancelled, 0, "recording the sound offer cancelled the active reaction")
route = "w/p/chat"
win.dispatchEvent(new Event("hashchange"))
assert.equal(cancelled, 1)
triggerMoment({ ...event(), captionQueued: true })
await Bun.sleep(90)
assert.equal(starts.at(-1)?.target, chat)
assert.equal(captions.length, 1)
assert.equal(sounds, 1)
access = false
await Bun.sleep(90)
assert.equal(cancelled, 2)
access = true
playReplay({ ...event(), project: "other" })
assert.equal(starts.length, 2)

route = "w/p/quest/one"
q.state = "judging"
cards = [node("quest")]
playReplay({ ...event(), name: "judge", reaction: "review", captionOnly: false, silent: true })
assert.equal(impacts, 1)
assert.equal(starts.length, 2, "milestone also started a compact scene")
cancelActive()

// Exercise arrival routing on the old stage before loading the new notice API.
const { captionTicket, showTicket } = await import("../../src/web/effects/reaction-caption.ts")
cards = []
const hidden = event()
triggerMoment(hidden)
await Bun.sleep(340)
assert.equal(engineStatus().queued, 0)
assert.equal(starts.length, 2)
const earlier = captionTicket(event())
showTicket(earlier)
assert.equal(frames.length, 0, "another occurrence stole this reaction")
const ticket = captionTicket(hidden)
notice = node("notice")
notice.dataset.occurrence = String(ticket.id)
notice.dataset.moment = hidden.name
showTicket(ticket)
frames.shift()!(0)
assert.ok(starts.at(-1)?.notice)
assert.equal(starts.at(-1)?.target, notice)
assert.equal(sounds, 1)
cancelActive()
const pending = event()
playReplay(pending)
cancelActive()
showTicket(captionTicket(pending))
frames.shift()?.(0)
assert.equal(starts.length, 3, "cancelled notice started")
triggerMoment(event())
savePrefs({ strength: "none" })
await Bun.sleep(100)
assert.equal(starts.length, 3)
savePrefs({ strength: "strong" })

cards = [node("quest")]
const replay = createReplay(playReplay, () => true)
replay.push({ ...event(), reaction: "status" })
replay.push({ ...event(), name: "judge", reaction: "review" })
replay.push({ ...event(), questId: "two" })
assert.equal(replay.pending(), 2)
replay.resume()
assert.equal(starts.at(-1)?.d.reaction, "review")
q.id = "two"
route = "w/p/quest/two"
cards = [node("quest")]
await Bun.sleep(780)
assert.equal(starts.length, 5)
assert.ok(starts[4]!.at - starts[3]!.at >= 690)
assert.equal(sounds, 1)
const last = starts.at(-1)!
const lost = captionTicket(last.d)
showTicket(lost)
notice.dataset.quest = q.id
notice.dataset.occurrence = String(lost.id)
notice.dataset.moment = last.d.name
last.target.area = 0
await Bun.sleep(100)
frames.shift()!(0)
assert.equal(starts.at(-1)?.target, notice, "lost row did not transfer to its own caption")
assert.equal(sounds, 1)
cancelActive()
cards = []
const stale = event()
playReplay(stale)
showTicket(captionTicket(stale))
for (let i = 0; i < 6; i++) frames.shift()!(0)
assert.equal(frames.length, 0, "notice lookup ran past the retry bound")
assert.equal(starts.length, 6, "a recycled caption for the same quest was animated")
assert.equal(engineStatus().playing, "")
console.log("One committed anchor, milestone priority, exact queued notice, cancellation and latest replay at 700 ms")

// A claim can arrive just after the queued row painted. Moving that row
// into the running group must not start a second arrival on its old caption.
// Losing the same row to scrolling still uses the caption.
for (const claimed of [true, false]) {
  q.state = "posted"
  cards = [node("board")]
  route = "w/p/board"
  const first = { ...arrival, questId: q.id, stateLabel: "Queued" }
  const count: number = starts.length
  playReplay(first)
  assert.equal(starts.length, count + 1)
  assert.equal(starts.at(-1)?.target, cards[0])
  const own = captionTicket(first)
  showTicket(own)
  notice.dataset.occurrence = String(own.id)
  notice.dataset.moment = first.name
  if (claimed) {
    q.state = "planning"
    playReplay({ ...event(), questId: q.id })
  }
  cards[0]!.area = 0
  await Bun.sleep(100)
  frames.shift()?.(0)
  assert.equal(starts.length, count + (claimed ? 1 : 2), claimed
    ? "claim replayed arrival on its old queued notice"
    : "scrolling away should hand the arrival to its own notice")
  if (!claimed) assert.equal(starts.at(-1)?.target, notice)
  cancelActive()
}
console.log("A claimed row plays one arrival while an offscreen row keeps its named notice")
