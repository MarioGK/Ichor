import assert from "node:assert/strict"
import { captionMotionObserver, motionPlan } from "./_god-caption-motion.ts"

function track(name: string, duration: number, offsets: number[], delay = 0, easing = "linear") {
  return { name: "god-cap-" + name, duration, delay, easing,
    frames: offsets.map(computedOffset => ({ computedOffset, transform: "none", opacity: computedOffset ? "1" : "0" })) }
}

const flag = track("flag-in", 440, [0, .65, 1])
const card = [
  track("land", 420, [0, .62, 1]),
  track("hop", 550, [0, .3, .55, .8, 1], 90, "steps(7)"),
  track("spark", 420, [0, .2, 1], 340),
  track("spark", 420, [0, .2, 1], 380),
  track("arrive", 360, [0, 1], 70),
]
const times = motionPlan("card", card)
assert.equal(times.overshoot, 420 * .62)
assert.equal(times.hop, 255)
assert.equal(times.rest, 800)
assert.equal(motionPlan("flag", [flag]).overshoot, 286)
assert.equal(motionPlan("header-in", [track("header-in", 420, [0, .62, 1])]).rest, 420)
assert.equal(motionPlan("fold", [track("fold", 340, [0, 1])]).fold, 170)
assert.equal(motionPlan("flag-out", [track("flag-out", 190, [0, 1])]).exit, 95)
for (const kind of ["none", "still", "static"]) {
  assert.deepEqual(motionPlan(kind, []), {})
  assert.throws(() => motionPlan(kind, [flag]), /Unexpected motion/)
}
for (const kind of ["card", "flag", "fold", "header-in", "card-out"])
  assert.throws(() => motionPlan(kind, []), /Missing/)
for (const omitted of card) assert.throws(() => motionPlan("card", card.filter(t => t !== omitted)), /Missing/)
assert.throws(() => motionPlan("flag", [{ ...flag, duration: 420 }]), /mistimed/)
assert.throws(() => motionPlan("flag", [track("flag-in", 440, [0, .62, 1])]), /Missing transform/)
assert.throws(() => motionPlan("card", card.map(t => ({ ...t, easing: "linear" }))), /stepped/)

// Exercise the injected code with no frame callbacks. Even a short-lived node
// must leave evidence, and an incorrect transform at the right offset must fail.
function fixture(peak: number) {
  let observe = () => {}
  class Observer {
    constructor(callback: () => void) { observe = callback }
    observe() {}
    disconnect() {}
  }
  let animation = {
    animationName: flag.name, playState: "running", currentTime: 12,
    effect: { getTiming: () => flag, getKeyframes: () => flag.frames, getComputedTiming: () => ({ endTime: 440 }) },
    addEventListener() {},
    play() { this.playState = "running" },
    pause() { this.playState = "paused" },
    finish() { this.playState = "finished" },
  }
  const node = {
    dataset: { godCaption: "flag", quest: "one", moment: "posted" }, offsetWidth: 100, isConnected: true,
    getAnimations: () => [animation], hasAttribute: () => false,
    querySelector: (s: string) => s === ".god-cap-body" ? {} : null,
  }
  let current: typeof node | null = null
  const page = {
    samples: [], captionMotion: [] as { occurrence: number; samples: unknown[] }[],
    liveEntrance: null as string | null,
    sampleCaptionMotion: (_phase: string) => false,
    captionPlaying: (_id: string, _kind: string) => false,
    sample: () => {
      // Model time passing between a seek and reading the rendered matrix.
      const time = animation.currentTime + (animation.playState === "running" ? 16 : 0)
      return { tx: time === 0 ? 105 : time === 286 ? peak : 0, ty: 0, scale: 1 }
    },
  }
  const inject = new Function("window", "document", "MutationObserver", "requestAnimationFrame",
    "getComputedStyle", "DOMMatrix", captionMotionObserver)
  inject(page, { querySelector: () => current }, Observer, () => {}, () => ({ opacity: "1", transform: "none" }), class { f = 0 })
  current = node
  observe()
  assert.equal(animation.currentTime, 12)
  page.sampleCaptionMotion("rest")
  assert.equal(animation.playState, "finished")
  current = null
  observe()
  assert.equal(page.captionMotion[0]?.samples.length, 5)
  animation = { ...animation, playState: "running", currentTime: 0 }
  current = { ...node }
  page.liveEntrance = "flag"
  observe()
  // No rAF callbacks. Require natural progress on this occurrence, never
  // the synchronous keyframe sweep or playback from the previous node.
  assert.equal(page.captionPlaying("one","flag"), false)
  assert.equal(page.captionMotion[1]?.samples.length, 0)
  animation.currentTime = 25
  assert.equal(page.captionPlaying("one","flag-out"), false)
  assert.equal(page.captionPlaying("one","flag"), true)
  assert.equal(page.captionMotion[1]?.samples.length, 4)
  assert.equal(animation.currentTime, 25)
  assert.equal(animation.playState, "running")
  page.sampleCaptionMotion("settled")
  assert.deepEqual(page.captionMotion.map(e => e.occurrence), [1, 2])
  assert.doesNotThrow(() => JSON.stringify(page.captionMotion))
}
fixture(-5)
assert.throws(() => fixture(0), /Incorrect flag slide/)
console.log("God chat motion phases, replacement, incorrect keyframes and disabled motion checked")
