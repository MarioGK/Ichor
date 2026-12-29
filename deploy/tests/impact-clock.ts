/** Deterministic tests for Ichor Impact clock, cue crossings, hit-stop, strengths, clipping and idempotent disposal. */
import assert from "node:assert/strict"
import { taskMoments } from "../../src/web/effects/happened.ts"
import type { Quest, Task } from "../../src/types.ts"
import { part, quest } from "../fake-live.ts"

// A timed sweep needs both endpoints from the same live update, even during replay.
const running = part(42, 2, "running") as unknown as Task
const done = part(42, 2, "done") as unknown as Task
const parts = [part(42, 1, "done"), done, part(42, 3, "waiting")] as unknown as Task[]
const [event] = taskMoments(running, done, quest(42, "Lantern", "working") as unknown as Quest, parts)
assert.deepEqual([event?.impact?.fromPct, event?.impact?.toPct], [42, 56],
  "The task event must preserve the completed meter interval for the sweep")

const {
  IMPACT_COLORS,
  IMPACT_CONTACTS,
  IMPACT_CUES,
  IMPACT_DURATIONS,
  IMPACT_HIT_STOP_MS,
  IMPACT_MAX_DELTA_MS,
  clampLabelCenter,
  createImpactClock,
  impactMode,
  intersectRects,
  phase,
  startImpact,
} = await import("../../src/web/effects/impact.ts")

// 1. Reference durations, contacts, cue tables and colors.
assert.deepEqual([...IMPACT_DURATIONS], [1750, 2050, 2400, 1900, 2300, 2150, 1580, 2410, 1900])
assert.deepEqual([...IMPACT_CONTACTS], [0.54, 0.65, 0.74, 0.43, 0.147, 0.52, 0.65, 0.63, 0.6])
assert.deepEqual(
  IMPACT_CUES.map(c => [...c]),
  [
    [0.17, 0.52, 0.7],
    [0.21, 0.64],
    [0.32, 0.71],
    [0.32, 0.68],
    [0.09, 0.37, 0.61],
    [0.31, 0.49, 0.64],
    [0.18, 0.61],
    [0.44, 0.66, 0.88],
    [0.34, 0.61],
  ],
)
assert.equal(IMPACT_HIT_STOP_MS, 66)
assert.equal(IMPACT_MAX_DELTA_MS, 70)
assert.equal(IMPACT_COLORS.red, "#ff4343")
assert.equal(IMPACT_COLORS.rose, IMPACT_COLORS.red)
assert.equal(IMPACT_COLORS.pale, "#ffa184")
assert.equal(IMPACT_COLORS.crimson, "#ed1c2b")
assert.equal(IMPACT_COLORS.mint, "#83f9cc")
assert.equal(IMPACT_COLORS.gold, "#ffd189")
assert.equal(IMPACT_COLORS.ivory, "#fff5ec")
assert.equal(IMPACT_COLORS.silver, "#bcddff")

// 2. phase() clamping and degenerate range.
assert.equal(phase(0, 0.2, 0.6), 0)
assert.equal(phase(0.2, 0.2, 0.6), 0)
assert.ok(Math.abs(phase(0.4, 0.2, 0.6) - 0.5) <= Number.EPSILON / 2, "midpoint within one ULP")
assert.equal(phase(0.6, 0.2, 0.6), 1)
assert.equal(phase(0.9, 0.2, 0.6), 1)
assert.equal(phase(0.5, 0.5, 0.5), 1)
assert.equal(phase(0.4, 0.5, 0.5), 0)

// 3. All nine durations complete accurately and emit each cue index exactly once.
for (let i = 0; i < 9; i++) {
  const clock = createImpactClock(i, { wild: false })
  const seenCues: number[] = []
  let elapsed = 0
  while (!clock.done) {
    const step = clock.step(50)
    elapsed += 50
    seenCues.push(...step.cues)
    assert.ok(step.t >= step.prev && step.t <= 1, `effect ${i} monotonic progress`)
    assert.equal(step.frozen, false, `effect ${i} should not freeze outside wild`)
  }
  const expected = IMPACT_CUES[i]!.map((_, k) => k)
  assert.deepEqual(seenCues, expected, `effect ${i} emits every cue exactly once`)
  assert.ok(
    elapsed >= IMPACT_DURATIONS[i]! && elapsed <= IMPACT_DURATIONS[i]! + 50,
    `effect ${i} finishes at ${elapsed}ms for duration ${IMPACT_DURATIONS[i]}ms`,
  )
  // Calling step() after completion stays done and emits no more cues.
  const after = clock.step(50)
  assert.equal(after.done, true)
  assert.deepEqual(after.cues, [])
}

// 4. Frame delta capped at 70ms.
{
  const clock = createImpactClock(0, { wild: false })
  const s = clock.step(500)
  assert.ok(Math.abs(s.t - 70 / 1750) < 1e-9, `expected capped delta 70/1750, got ${s.t}`)
}

// 5. Wild hit-stop pauses for 66ms at contact and never repeats cues during freeze.
for (let i = 0; i < 9; i++) {
  const clock = createImpactClock(i, { wild: true })
  const seenCues: number[] = []
  let frozenMs = 0
  let wasFrozen = false
  while (!clock.done) {
    const step = clock.step(16)
    if (step.frozen) {
      wasFrozen = true
      frozenMs += 16
      assert.equal(step.t, step.prev, `effect ${i} progress holds during freeze`)
      assert.deepEqual(step.cues, [], `effect ${i} emits no cues during freeze`)
    } else {
      seenCues.push(...step.cues)
    }
  }
  assert.equal(wasFrozen, true, `effect ${i} triggers wild hit-stop`)
  assert.ok(frozenMs >= 66 && frozenMs < 66 + 16, `effect ${i} freezes ~66ms, got ${frozenMs}ms`)
  assert.deepEqual(
    seenCues,
    IMPACT_CUES[i]!.map((_, k) => k),
    `effect ${i} emits every cue exactly once across freeze`,
  )
}

// 6. Strength and reduced-motion modes.
assert.deepEqual(impactMode("none", false, 0), { visual: false, big: false, wild: false, calm: false, hitStopMs: 0 })
assert.deepEqual(impactMode("wild", true, 2), { visual: false, big: false, wild: false, calm: false, hitStopMs: 0 })
assert.deepEqual(impactMode("calm", false, 2), { visual: true, big: false, wild: false, calm: true, hitStopMs: 0 })
assert.deepEqual(impactMode("strong", false, 0), { visual: true, big: false, wild: false, calm: false, hitStopMs: 0 })
assert.deepEqual(impactMode("strong", false, 6), { visual: true, big: false, wild: false, calm: false, hitStopMs: 0 })
for (const milestone of [1, 2, 3, 4, 5, 7, 8]) {
  assert.deepEqual(impactMode("strong", false, milestone), {
    visual: true,
    big: true,
    wild: false,
    calm: false,
    hitStopMs: 0,
  })
}
for (let i = 0; i < 9; i++) {
  assert.deepEqual(impactMode("wild", false, i), {
    visual: true,
    big: true,
    wild: true,
    calm: false,
    hitStopMs: 66,
  })
}

// 7. Clip intersection and label clamping math.
type RectLike = Parameters<typeof intersectRects>[0]
const vp: RectLike = { left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 }
const inside: RectLike = { left: 20, top: 100, right: 370, bottom: 300, width: 350, height: 200 }
assert.deepEqual(intersectRects(vp, inside), inside)
const partial: RectLike = { left: -40, top: 700, right: 200, bottom: 900, width: 240, height: 200 }
assert.deepEqual(intersectRects(vp, partial), { left: 0, top: 700, right: 200, bottom: 844, width: 200, height: 144 })
const outside: RectLike = { left: 400, top: 0, right: 600, bottom: 100, width: 200, height: 100 }
assert.equal(intersectRects(vp, outside), null)

assert.deepEqual(clampLabelCenter(10, 5, 100, 28, vp, 4), [54, 18])
assert.deepEqual(clampLabelCenter(380, 840, 100, 28, vp, 4), [336, 826])
assert.deepEqual(clampLabelCenter(195, 200, 100, 28, vp, 4), [195, 200])

// 8. Idempotent disposal via startImpact in a headless environment (no DOM).
{
  let ended = 0
  let cleaned = 0
  const stop = startImpact(
    { index: 0, draw: () => {}, cleanup: () => { cleaned++ } },
    {} as HTMLElement,
    () => {},
    () => { ended++ },
  )
  assert.equal(cleaned, 1)
  assert.equal(ended, 1)
  stop()
  stop()
  assert.equal(cleaned, 1, "cleanup runs only once")
  assert.equal(ended, 1, "onEnd runs only once")
}

console.log("impact clock, cue crossings, freeze, strengths, clipping and idempotent disposal passed")
