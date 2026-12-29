/** Drive the real catalogue factories and clock without a page, audio device or live store. */
import assert from "node:assert/strict"
import { mock } from "bun:test"

let reduced = false, unlocked = false, overlays = 0, notices = 0, activeSounds = 0
let frame = 0, now = 0
const frames = new Map<number, FrameRequestCallback>()
const cues: number[][] = [], fills: number[][] = []
const forbidden = () => assert.fail("preview touched a live service")
const win = Object.assign(new EventTarget(), { innerWidth: 360, innerHeight: 800 })
class Rect {
  constructor(public left: number, public top: number, public width: number, public height: number) {}
  get right() { return this.left + this.width }
  get bottom() { return this.top + this.height }
}
const context = new Proxy({
  fillRect: (...args: number[]) => fills.push(args),
}, { get: (obj, key) => Reflect.get(obj, key) ?? (() => {}) })
const doc = Object.assign(new EventTarget(), {
  hidden: false, hasFocus: () => true,
  documentElement: { dataset: {}, append() { overlays++ } },
  createElement(tag: string) {
    assert.equal(tag, "canvas")
    return { style: {}, setAttribute() {}, getContext: () => context, remove() { overlays-- } }
  },
  querySelector(selector: string) {
    assert.equal(selector, ".app")
    return { hasAttribute: () => false }
  },
  querySelectorAll(selector: string) {
    assert.equal(selector, ".mn-phonebar, .tabbar", "quest and badge queries must stay inside the preview")
    return []
  },
})
Object.assign(globalThis, {
  window: win, document: doc, DOMRect: Rect, Element: class {},
  addEventListener: win.addEventListener.bind(win),
  matchMedia: () => ({ matches: reduced }),
  requestAnimationFrame(fn: FrameRequestCallback) { frames.set(++frame, fn); return frame },
  cancelAnimationFrame(id: number) { frames.delete(id) },
})
function tick() {
  now += 70
  assert.equal(frames.size, 1)
  const callbacks = [...frames.values()]
  frames.clear()
  for (const fn of callbacks) fn(now)
}
mock.module("../../src/web/live.ts", () => ({
  liveSnapshot: forbidden, questHeard: forbidden, projectHeard: forbidden, leaderHeard: forbidden, onLive: () => () => {},
}))
mock.module("../../src/web/where.ts", () => ({ where: () => "settings/effects" }))
const { chatSceneAllowed } = await import("../../src/web/effects/caption-queue.ts")
mock.module("../../src/web/effects/caption-queue.ts", () => ({ chatSceneAllowed, captionMoment() { notices++; return true } }))
mock.module("../../src/web/effects/inbox-moment.ts", () => ({
  clearInboxMoments: forbidden, showInboxMoment: forbidden, illustrateInbox: forbidden,
}))
mock.module("../../src/web/effects/feel.ts", () => ({ vibrateMoment: forbidden }))
mock.module("../../src/web/effects/stage-space.ts", () => ({ cardMasks: () => [], clearPosition: forbidden, focalSpace: forbidden }))
mock.module("../../src/web/effects/sound.ts", () => ({
  soundEligible: () => unlocked, audioState: () => ({}), playMomentSound: forbidden, SOUND_LENGTH: {},
  stopAllSounds: forbidden, suspendAudio: forbidden,
  playImpactCue(index: number, hit: number) {
    cues.push([index, hit])
    activeSounds++
    return { stop() { activeSounds-- } }
  },
}))
const stage = await import("../../src/web/effects/stage.ts")
assert.equal(typeof stage.subscribeSampleInterrupt, "function", "Play all needs a stage signal when live work interrupts previews")
const { sampleImpact } = await import("../../src/web/effects/impact-sample.ts")
const { IMPACT_CUES, IMPACT_DURATIONS } = await import("../../src/web/effects/impact.ts")
const { prefs } = await import("../../src/web/effects/prefs.ts")
const { getChatBarSnapshot } = await import("../../src/web/effects/impact-chat.ts")
const { feastUiSnapshot } = await import("../../src/web/effects/say.ts")
const { met } = await import("../../src/web/effects/met.ts")
let writes = 0
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() { writes++ } } })
const before = JSON.stringify([stage.engineStatus(), feastUiSnapshot(), met()])
let sourceReads = 0, badgeReads = 0, missing = false
const thinBar = {
  isConnected: true, getAttribute: () => "60", querySelector: () => null,
  getBoundingClientRect: () => new Rect(10, 90, 300, 4),
}
const target = {
  dataset: { quest: "fx-preview" }, isConnected: true, hasAttribute: () => false, getAttribute: () => null,
  getBoundingClientRect: () => new Rect(10, 20, 300, 80),
  querySelector: (s: string) => s === "[data-main-button]" ? control : s === ".gchat-thin-bar" ? thinBar : null,
  querySelectorAll: (s: string) => s === ".gk-meter-seg" ? [control, control, control] : [],
}
const control = { isConnected: true, getAttribute: () => "active", getBoundingClientRect: () => new Rect(20, 30, 44, 44) }
const source = {
  ...target, getBoundingClientRect() { sourceReads++; return new Rect(30, 90, 200, 4) },
}
function plate(index: number) {
  return {
    ...target, dataset: { previewIndex: String(index) },
    querySelector(s: string) {
      if (s.includes("data-preview-source")) return missing ? null : source
      if (s.includes(".gb-row") || s.includes(".gb-ftab")) return target
      return null
    },
    querySelectorAll(s: string) {
      if (s.includes("data-nav")) badgeReads++
      return !missing && s.includes('data-quest="fx-preview"') ? [target] : []
    },
  } as unknown as HTMLElement
}
const unexpected = () => assert.fail("interruption advanced Play all")
let completed = 0
const complete = () => { completed++ }
Object.assign(prefs(), { strength: "none", sound: true, anyway: false })
unlocked = true
for (const [index, duration] of IMPACT_DURATIONS.entries()) {
  cues.length = 0
  const stop = sampleImpact(index, plate(index), complete)
  assert.ok(stop, "scene " + index)
  const start = now
  for (let i = 0; i < 45 && frames.size; i++) tick()
  assert.equal(completed, index + 1)
  assert.ok(now - start >= duration && now - start < duration + 150)
  assert.deepEqual(cues, IMPACT_CUES[index]!.map((_, hit) => [index, hit]))
  stop()
  stop()
  assert.equal(activeSounds, 0)
  assert.equal(overlays, 0)
}
assert.ok(sourceReads > 0, "board departure was measured locally")
assert.equal(getChatBarSnapshot("fx-preview"), null)
missing = true
for (const i of [-1, 2, 6, 7, 8, 9]) assert.equal(sampleImpact(i, plate(i), unexpected), null)
missing = false
assert.equal(sampleImpact(1, plate(0), unexpected), null)
prefs().strength = "wild"
reduced = true
unlocked = false
cues.length = 0
const still = sampleImpact(3, plate(3), unexpected)
assert.ok(still)
for (let i = 0; i < 14; i++) tick()
assert.equal(overlays, 0)
assert.deepEqual(cues, [])
prefs().anyway = true
const old = sampleImpact(8, plate(8), unexpected)
assert.ok(old)
assert.equal(overlays, 1)
tick()
tick()
assert.ok(fills.some(([x, y]) => x === 194 && y === 89), "82% of the local bar")
const root = plate(7)
const stop = sampleImpact(7, root, unexpected)
assert.ok(stop)
old()
still()
tick()
assert.ok(badgeReads > 0)
stage.stopSample(root)
stop()
assert.equal(overlays, 0)
assert.equal(frames.size, 0)
unlocked = true
prefs().strength = "none"
const cancelled = sampleImpact(4, plate(4), unexpected)
assert.ok(cancelled)
for (let i = 0; i < 6; i++) tick()
assert.equal(activeSounds, 1)
cancelled()
cancelled()
assert.equal(activeSounds, 0)
assert.equal(frames.size, 0)
prefs().strength = "strong"
assert.equal(writes, 0)
assert.equal(notices, 0)
assert.equal(JSON.stringify([stage.engineStatus(), feastUiSnapshot(), met()]), before)

let interrupts = 0
const unsubscribe = stage.subscribeSampleInterrupt(() => { interrupts++ })
for (const play of [stage.playReplay, stage.triggerMoment]) {
  assert.ok(sampleImpact(3, plate(3), unexpected))
  play({ name: "passed", captionOnly: true })
  assert.equal(frames.size, 0)
  assert.equal(overlays, 0)
}
assert.equal(interrupts, 2)
assert.equal(notices, 2)
unsubscribe()
stage.triggerMoment({ name: "task", questId: "real" })
assert.equal(stage.engineStatus().queued, 1)
assert.equal(sampleImpact(3, plate(3), unexpected), null)
assert.equal(stage.sampleMoment("task", root), 0)
stage.stopSample(root)
assert.equal(interrupts, 2)
assert.deepEqual(stage.takeWaiting().map(d => d.questId), ["real"])
console.log("Nine production scenes, local source and badge, still cues, replacement, cleanup and live priority passed")
