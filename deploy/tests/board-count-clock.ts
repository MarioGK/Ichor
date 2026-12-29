/** A busy frame can carry a timestamp earlier than the render that requested it. */
import assert from "node:assert/strict"
import { mock } from "bun:test"

let previous = 0, displayed = 0
let frame: FrameRequestCallback | undefined
mock.module("react", () => ({
  useState: () => [previous, (next: number) => { displayed = next }],
  useRef: () => ({ current: previous }),
  useEffect: (run: () => void) => run(),
  useSyncExternalStore: () => undefined,
}))
mock.module("../../src/web/effects/prefs.ts", () => ({
  POWER: { strong: 1 }, prefs: () => ({ strength: "strong" }), reducedMotion: () => false,
}))
mock.module("../../src/web/effects/answer.ts", () => ({ answer() {} }))
mock.module("../../src/web/effects/feel.ts", () => ({ feel() {} }))
globalThis.requestAnimationFrame = callback => { frame = callback; return 1 }
const { useCountUp } = await import("../../src/web/game/kit/clock.tsx")

for (const [from, to] of [[0, 1], [41, 42], [9, 0]] as const) {
  previous = displayed = from
  const start = performance.now()
  useCountUp(to)
  assert.ok(frame)
  frame(start - 100)
  console.log("Late first frame", { from, to, displayed, rounded: Math.round(displayed) })
  assert.equal(displayed, from, "A delayed frame cannot reverse the change")
  frame(performance.now() + 100)
  assert.ok(displayed > Math.min(from, to) && displayed < Math.max(from, to))
  frame(performance.now() + 400)
  assert.equal(displayed, to)
}
