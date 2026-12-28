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
function fixture(kind: "flag" | "card", peak: number) {
  let observe = () => {}
  class Observer {
    constructor(callback: () => void) { observe = callback }
    observe() {}
    disconnect() {}
  }
  const makeAnimation = (t: typeof flag) => ({
    animationName: t.name, playState: "running", currentTime: 12,
    effect: { getTiming: () => t, getKeyframes: () => t.frames, getComputedTiming: () => ({ endTime: t.duration + t.delay }) },
    addEventListener() {},
    play() { this.playState = "running" },
    pause() { this.playState = "paused" },
    finish() { this.playState = "finished" },
  })
  const tracks = kind === "card" ? card : [flag]
  let animations = tracks.map(makeAnimation)
  const portrait = {}
  const node = {
    dataset: { godCaption: kind, quest: "one", moment: "posted" }, offsetWidth: 100, isConnected: true,
    getAnimations: () => animations, hasAttribute: () => false,
    querySelector: (s: string) => s === ".god-cap-body" ? {} : kind === "card" ? portrait : null,
  }
  let current: typeof node | null = null
  const page = {
    samples: [], captionMotion: [] as { occurrence: number; samples: unknown[] }[],
    liveEntrance: null as string | null,
    sampleCaptionMotion: (_phase: string) => false,
    captionPlaying: (_id: string, _kind: string) => false,
    sample: () => {
      // Model time passing between a seek and reading the rendered matrix.
      const animation = animations[0]!
      const time = animation.currentTime + (animation.playState === "running" ? 16 : 0)
      if (kind === "card") return { tx: 0, opacity: 1,
        ty: time === 0 ? -24 : time === times.overshoot ? peak : 0,
        scale: time === 0 ? .94 : time === times.overshoot ? 1.01 : 1 }
      return { tx: time === 0 ? 105 : time === 286 ? peak : 0, ty: 0, scale: 1 }
    },
  }
  const inject = new Function("window", "document", "MutationObserver", "requestAnimationFrame",
    "getComputedStyle", "DOMMatrix", captionMotionObserver)
  inject(page, { querySelector: () => current }, Observer, () => {}, (el: object) => ({
    opacity: animations[0]!.currentTime === times.between ? "0" : "1",
    transform: el === portrait && animations[1]?.currentTime === times.hop ? "-5" : "none",
  }), class { f: number; constructor(value = "0") { this.f = Number(value) } })
  current = node
  observe()
  assert.equal(animations[0]!.currentTime, 12)
  page.sampleCaptionMotion("rest")
  assert.equal(animations[0]!.playState, "finished")
  current = null
  observe()
  assert.equal(page.captionMotion[0]?.samples.length, kind === "card" ? 7 : 5)
  animations = tracks.map(t => ({ ...makeAnimation(t), currentTime: 0 }))
  current = { ...node }
  page.liveEntrance = kind
  observe()
  // No rAF callbacks. Require natural progress on this occurrence, never
  // the synchronous keyframe sweep or playback from the previous node.
  assert.equal(page.captionPlaying("one",kind), false)
  assert.equal(page.captionMotion[1]?.samples.length, 0)
  animations.forEach(a => { a.currentTime = 25 })
  // Under load the landing can finish while the portrait is still moving.
  if (kind === "card") {
    animations[0]!.currentTime = 420
    animations[0]!.finish()
  }
  const saved = animations.map(a => [a.currentTime, a.playState])
  assert.equal(page.captionPlaying("one",kind+"-out"), false)
  assert.equal(page.captionPlaying("one",kind), true)
  assert.equal(page.captionMotion[1]?.samples.length, kind === "card" ? 6 : 4)
  assert.deepEqual(animations.map(a => [a.currentTime, a.playState]), saved)
  page.sampleCaptionMotion("settled")
  assert.deepEqual(page.captionMotion.map(e => e.occurrence), [1, 2])
  assert.doesNotThrow(() => JSON.stringify(page.captionMotion))
}
fixture("card", 2)
assert.throws(() => fixture("card", 0), /Incorrect landing transforms/)
fixture("flag", -5)
assert.throws(() => fixture("flag", 0), /Incorrect flag slide/)
console.log("God chat motion phases, replacement, incorrect keyframes and disabled motion checked")
