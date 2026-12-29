/** Exercise the stage with a controlled live snapshot and a manually advanced frame.
 * The browser proofs cover the actual layout and painter. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import type { MomentDetail } from "../../src/web/effects/types.ts"
import type { Destination } from "../../src/web/effects/impact-route.ts"
import type { ImpactFrame, ImpactScene } from "../../src/web/effects/impact.ts"

let route = "w/p/quest/q"
const q = { id: "q", project: "p", state: "working", ended: 42, report: false, wants: false }
const task = { n: 2, state: "done" }
const project = { id: "p", live: "https://example.invalid" }
mock.module("../../src/web/live.ts", () => ({
  liveSnapshot: () => ({ project: [project] }),
  useLiveStore: { getState: () => ({ tasksByQuest: new Map([["q", [task]]]) }) },
  questHeard: (id: string) => id === q.id ? q : undefined,
  projectHeard: (id: string) => id === project.id,
  leaderHeard: () => undefined, onLive: () => () => {},
}))
mock.module("../../src/web/where.ts", () => ({ where: () => route }))
let chatAllowed = true
const notices: string[] = []
const queuedCaptions: string[] = []
mock.module("../../src/web/effects/caption-queue.ts", () => ({
  captionMoment(d: MomentDetail) { notices.push(d.name); return true },
  chatSceneAllowed: () => chatAllowed,
  queueGodCaption(d: MomentDetail) { queuedCaptions.push(d.name); return d },
}))
const places = await import("../../src/web/effects/places.ts")
mock.module("../../src/web/effects/places.ts", () => ({
  ...places, visibleBox: (el: { area: number }) => el?.area ? { area: el.area, visible: {} } : null,
}))
let scene: ImpactScene, cleaned = 0, hosts = 0
let cue: (index: number, hit: number) => void
let played = 0, stopped = 0
const sound = await import("../../src/web/effects/sound.ts")
mock.module("../../src/web/effects/sound.ts", () => ({
  ...sound,
  playImpactCue() {
    played++
    return { endAt: 1, stop(fade: boolean) { if (fade) stopped++ } }
  },
}))
const impact = await import("../../src/web/effects/impact.ts")
mock.module("../../src/web/effects/impact.ts", () => ({
  ...impact, startImpact(next: ImpactScene, _root: HTMLElement, onCue: typeof cue) {
    scene = next
    cue = onCue
    return () => next.cleanup()
  },
}))

function card(kind: string, selector: string, area: number, state = q.state) {
  const endpoint = { area, closest: () => null }
  const pane = { area: 10000, contains: (el: unknown) => el === endpoint }
  const root = { ...pane, getAttribute: () => null, querySelectorAll: (): unknown[] => [row] }
  const row = {
    area: 5000, dataset: { state, quest: q.id },
    closest: (s: string) => s === ".gb-panel" ? pane : [".gchat", ".gb-root", ".gb-deck"].includes(s) ? root : null,
    matches: (s: string) => s.split(",").includes(kind),
    querySelector: (s: string) => s === ".gq-scroll" ? pane : null,
    querySelectorAll: (s: string) => s.split(",").includes(selector) ? [endpoint] : [],
  }
  return { row, endpoint }
}
const detail = card(".gq-page", '.gq-journey [role="progressbar"]', 60)
const chat = card(".gchat-qrow", ".gchat-qrow-hit .gk-sigil", 600)
const board = card(".gb-row", ".gb-row-art", 900, "judging")
const duplicate = card(".gb-row", ".gb-row-art", 120, "judging")
let cards = [detail, chat, board, duplicate]
const win = new EventTarget()
Object.assign(globalThis, {
  window: win, CSS: { escape: (id: string) => id }, addEventListener: win.addEventListener.bind(win),
  document: Object.assign(new EventTarget(), {
    hidden: false, hasFocus: () => true,
    documentElement: { dataset: {}, append() { hosts++ } },
    createElement: () => ({ dataset: {}, setAttribute() {}, remove() { hosts-- } }),
    querySelector: (s: string) => s === ".app" ? { hasAttribute: () => false } : null,
    querySelectorAll: (s: string) => s.includes('[data-quest="q"]') ? cards.map(c => c.row) : [],
  }),
})
const { destination } = await import("../../src/web/effects/impact-route.ts")
const base = { questId: "q", project: "p" }
const done: MomentDetail = { ...base, name: "vein", taskN: 2, impact: { fromPct: 42, toPct: 56, done: 2, total: 3 } }
const review: MomentDetail = { ...base, name: "judge" }
const repair: MomentDetail = { ...base, name: "back" }
assert.equal(destination({ ...base, name: "stuck" }), undefined)
assert.equal(destination({ ...base, name: "asks", decision: "plan" }), undefined)
assert.equal(destination({ ...done, project: "other" }), null)
assert.equal(destination({ ...done, questId: "other" }), null)
assert.equal(destination(done)?.endpoint, detail.endpoint, "completed part targets the open quest progress bar")
assert.equal(destination({ ...done, name: "task" })?.endpoint, detail.endpoint)
route = "w/other/quest/q"
assert.equal(destination(done), null)
route = "w/p/quest/q"
task.state = "running"
assert.equal(destination(done), null)
task.state = "done"
detail.endpoint.area = 0
assert.equal(destination(done), null)
detail.endpoint.area = 60
assert.equal(destination(review), null)
route = "w/p/board"
q.state = "judging"
assert.equal(destination(review)?.card, board.row)
board.endpoint.area = 0
assert.equal(destination(review)?.card, duplicate.row)
duplicate.endpoint.area = 0
assert.equal(destination(review), null)

// The baseline has the router but no local renderer. Exercise routing before loading the stage.
const { localImpact: buildLocal } = await import("../../src/web/effects/impact-local.ts")
const landings: Destination[] = []
mock.module("../../src/web/effects/impact-local.ts", () => ({
  localImpact(d: MomentDetail, target: Destination) {
    const local = buildLocal(d, target)
    assert.ok(local)
    landings.push(target)
    return { ...local, cleanup() { cleaned++; local.cleanup() } }
  },
}))
const { playReplay, engineStatus, triggerMoment, takeWaiting } = await import("../../src/web/effects/stage.ts")
assert.ok(playReplay(review))
assert.deepEqual(notices, ["judge"])
assert.equal(hosts, 0)
board.endpoint.area = 900
assert.ok(playReplay({ ...review }))
assert.equal(hosts, 1)
assert.equal(scene!.index, 3)
cue!(3, 0)
q.state = "working"
cue!(3, 1)
assert.equal(played, 1, "a stale scene cannot start its next cue")
scene!.draw({} as ImpactFrame) // Must cancel before touching the canvas.
assert.equal(hosts, 0)
assert.equal(cleaned, 1)
assert.equal(stopped, 1)
assert.equal(engineStatus().playing, "")
route = "w/p/chat"
board.row.dataset.state = "working"
assert.equal(destination(repair)?.card, chat.row, "active pane wins over larger board copy")
assert.ok(playReplay(repair))
assert.equal(scene!.index, 4)
cards = []
scene!.draw({} as ImpactFrame)
assert.equal(hosts, 0)
assert.equal(cleaned, 2)
assert.deepEqual(notices, ["judge", "judge", "back"])

const release: MomentDetail = { ...base, name: "asks", decision: "release" }
q.state = "push?"
cards = [card(".gchat-qcard", "[data-main-button]", 60)]
assert.equal(destination(release), null)
cards = [card(".gchat-qcard", '[data-move="push"]', 60)]
assert.ok(destination(release))
q.wants = true
assert.equal(destination(release), null)
q.wants = false
route = "w/p/board"
q.state = "delivered"
const tile = card(".gb-win-item", ".gb-art-svg", 200)
cards = [tile]
const delivered: MomentDetail = { ...base, name: "delivered", ended: 42, impact: { confirmedLive: true } }
assert.equal(destination({ ...delivered, ended: 41 }), null)
assert.equal(destination({ ...delivered, report: true }), null)
assert.equal(destination({ ...delivered, impact: {} }), undefined)
cards = [board]
const lookupUntil = performance.now() + 1000
assert.equal(playReplay(delivered, lookupUntil), false, "old row cannot acknowledge a delivery before React commits")
assert.deepEqual(notices, ["judge", "judge", "back"])
cards = [tile]
assert.ok(playReplay(delivered, lookupUntil))
assert.equal(scene!.index, 2)
assert.equal(landings.at(-1)?.endpoint, tile.endpoint, "no glide capture, land on the visible tile")
assert.equal(hosts, 1)
q.report = true
scene!.draw({} as ImpactFrame)
assert.equal(hosts, 0)
assert.equal(cleaned, 3)

route = "w/p/chat"
q.state = "working"
q.report = false
cards = [chat]
const returned: MomentDetail = { ...repair, reaction: "return", stateLabel: "Working", repairCount: 1 }
const running: MomentDetail = { ...base, name: "vein", taskN: 2, stateLabel: "Working", reaction: "status", captionOnly: true }
triggerMoment(returned)
triggerMoment(running)
assert.deepEqual(takeWaiting(), [returned], "repair survives the task status before the first lookup")
const other: MomentDetail = { ...review, questId: "other" }
triggerMoment(other)
triggerMoment(returned)
triggerMoment({ ...running, reaction: "progress" })
assert.deepEqual(takeWaiting(), [other, returned], "repair survives behind another lookup")
const completed: MomentDetail = { ...done, reaction: "progress", stateLabel: "Done" }
triggerMoment(completed)
triggerMoment({ ...running, taskN: 3 })
assert.deepEqual(takeWaiting(), [completed], "starting the next part preserves completion")
triggerMoment(completed)
triggerMoment(running)
assert.deepEqual(takeWaiting(), [running], "restarting the same part cancels completion")
assert.ok(playReplay(returned))
assert.equal(scene!.index, 4)
triggerMoment(running)
assert.equal(hosts, 1, "task status leaves the active repair intact")
assert.equal(engineStatus().queued, 0)
q.state = "judging"
const reviewing: MomentDetail = { ...review, reaction: "review", stateLabel: "Angel review" }
triggerMoment(reviewing)
assert.equal(hosts, 0, "renewed review cancels the obsolete repair immediately")
triggerMoment(running)
assert.deepEqual(takeWaiting(), [reviewing], "task status preserves the current review")
const noticesBeforeGate = notices.length
const queuedBeforeGate = queuedCaptions.length
chatAllowed = false
assert.equal(playReplay(reviewing), true, "blocked chat scene completes without launching")
assert.equal(hosts, 0, "blocked chat scene must not mount an impact host")
assert.equal(notices.length, noticesBeforeGate, "blocked chat scene must not emit a caption notice")
assert.equal(queuedCaptions.length, queuedBeforeGate, "blocked chat scene must not queue a God caption")
chatAllowed = true
console.log("Impact routing passed for detail progress, board review, chat repair, release controls, local delivery and cancellation")
