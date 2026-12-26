import assert from "node:assert/strict"
import type { CaptionClock } from "../../src/web/effects/caption-clock.ts"

// Check the shared entry point before loading the clock introduced with captions.
const effects = await Bun.file(new URL("../../src/web/effects.tsx", import.meta.url)).text()
assert.ok(/\bmountCaptions\s*\(/.test(effects), "Effects must mount the caption queue for overlapping events")
const { captionQueue } = await import("../../src/web/effects/caption-clock.ts")

let now = 0
const timers = new Map<() => void, number>()
const clock: CaptionClock = {
  now: () => now,
  after(ms, wake) {
    timers.set(wake, now + ms)
    return () => timers.delete(wake)
  },
}
let visible: readonly number[] = []
const read = new Map<number, number>(), starts: number[] = []
const queue = captionQueue<number>(rows => {
  assert.ok(rows.length <= 2)
  assert.equal(new Set(rows).size, rows.length)
  for (const id of rows) if (!read.has(id)) {
    starts.push(id)
    read.set(id, 0)
  }
  visible = rows
}, clock)
function advance(ms: number) {
  const end = now + ms
  while (now < end) {
    const next = Math.min(end, ...timers.values())
    for (const id of visible) read.set(id, read.get(id)! + next - now)
    now = next
    for (const [wake, at] of timers) if (at === now) {
      timers.delete(wake)
      wake()
    }
  }
}

const dwell = [4200, 2100, 5100, 3000, 3000, 2800, 6500, 2200]
queue.capacity(2)
for (let i = 0; i < 4; i++) {
  assert.equal(now, i * 700)
  queue.push(i, dwell[i]!)
  advance(700)
}
assert.deepEqual(visible, [0, 2])
for (let i = 4; i < dwell.length; i++) queue.push(i, dwell[i]!)
queue.capacity(0)
assert.equal(timers.size, 0)
queue.push(11, 1800)
advance(60_000)
assert.deepEqual([...read.values()], [2800, 2100, 0])
queue.capacity(1)
advance(1400)
assert.deepEqual(visible, [2])
queue.capacity(2)
advance(30_000)
assert.deepEqual(starts, [...dwell.map((_, i) => i), 11])
assert.deepEqual([...read.values()], [...dwell, 1800])
assert.deepEqual(visible, [])
assert.equal(timers.size, 0)

queue.push(8, 3000)
queue.push(9, 3000)
queue.push(10, 3000)
queue.retain(id => id === 10)
assert.deepEqual(visible, [10])
queue.clear()
assert.equal(timers.size, 0)
advance(5000)
assert.deepEqual(visible, [])
console.log("700 ms arrivals, burst overflow, foreground dwell, workspace filtering and cleanup passed")
