import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { MomentDetail } from "../../src/web/effects/types.ts"

assert.ok(existsSync(new URL("../../src/web/effects/replay.ts", import.meta.url)), "Missed moments have no replay queue")
const { createReplay } = await import("../../src/web/effects/replay.ts")

let now = 0, serial = 0
const timers = new Map<number, { at: number; run: () => void }>()
function tick(ms: number) {
  now += ms
  const first = timers.entries().next().value
  if (first && first[1].at <= now) {
    timers.delete(first[0])
    first[1].run()
  }
}

const originals = { setTimeout, clearTimeout }
const clock = Object.getOwnPropertyDescriptor(performance, "now")
try {
  Object.defineProperty(performance, "now", { configurable: true, value: () => now })
  Object.assign(globalThis, {
    setTimeout(run: () => void, delay: number) {
      assert.equal(timers.size, 0, "only one wake-up")
      timers.set(++serial, { at: now + delay, run })
      return serial
    },
    clearTimeout(id: number) { timers.delete(id) },
  })

  let ready = false, blocked = true
  const starts: [number, number, string][] = []
  const replay = createReplay(m => {
    if (blocked) {
      m.questIds![0] = "failed"
      return false
    }
    starts.push([now, m.taskN!, m.questIds![0]!])
    return true
  }, () => ready)
  const event: MomentDetail = { name: "vein", questIds: ["first"], taskN: 1 }
  replay.push(event)
  replay.push(event)
  event.questIds![0] = "later"
  for (const taskN of [2, 3, 4]) replay.push({ ...event, taskN })
  replay.resume()
  assert.equal(replay.pending(), 5)
  assert.equal(timers.size, 0)
  replay.pause()
  ready = true
  tick(1000)
  assert.equal(starts.length, 0)
  replay.resume()
  assert.equal(replay.pending(), 5)
  blocked = false
  tick(50)
  assert.deepEqual(starts, [[1050, 1, "first"]])
  replay.resume()
  replay.resume()
  replay.push({ ...event, taskN: 5 })
  tick(699)
  assert.equal(starts.length, 1)
  tick(1)
  replay.pause()
  replay.pause()
  assert.equal(timers.size, 0)
  tick(2000)
  assert.equal(replay.pending(), 4)
  replay.resume()
  assert.equal(starts.length, 3)
  tick(100)
  replay.pause()
  replay.resume()
  tick(599)
  assert.equal(starts.length, 3)
  ready = false
  tick(1)
  assert.equal(replay.pending(), 3)
  ready = true
  replay.resume()
  tick(800) // A late timer must not shorten the following interval.
  tick(699)
  assert.equal(starts.length, 5)
  tick(1)
  replay.resume()
  assert.deepEqual(starts, [
    [1050, 1, "first"], [1750, 1, "first"], [3750, 2, "later"],
    [4450, 3, "later"], [5250, 4, "later"], [5950, 5, "later"],
  ])
  assert.equal(replay.pending(), 0)
  assert.equal(timers.size, 0)

  // Another device saw the first delivery while this page was waiting for its stage.
  const launched: string[] = []
  const deliveries = createReplay(m => {
    launched.push(m.questId!)
    return true
  }, () => true, m => m.questId === "seen")
  deliveries.pause()
  for (const questId of ["seen", "waiting", "last"]) deliveries.push({ name: "delivered", questId })
  deliveries.resume()
  assert.deepEqual(launched, ["waiting"])
  tick(700)
  deliveries.resume()
  assert.deepEqual(launched, ["waiting", "last"])
  assert.equal(timers.size, 0)
} finally {
  Object.assign(globalThis, originals)
  if (clock) Object.defineProperty(performance, "now", clock)
  else Reflect.deleteProperty(performance, "now")
}
console.log("Replay preserves repeated moments, launch order and 700 ms spacing across pauses and readiness changes.")
