import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { Quest } from "../../src/types.ts"
import { questMoments } from "../../src/web/effects/happened.ts"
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

  const work: Quest = { id: "a/7", n: 7, title: "Lamp", goal: "Repair the lamp", project: "a", state: "posted", events: [], at: 1, round: 2 }
  const five: MomentDetail[] = []
  let previous = work
  for (const state of ["planning", "asking", "working", "judging", "working"] as const) {
    const current = { ...previous, state }
    five.push(...questMoments(previous, current, [current]))
    previous = current
  }
  const shown: MomentDetail[] = []
  const missed = createReplay(m => { shown.push(m); return true }, () => true)
  for (const m of five) missed.push(m)
  console.log("Five changes:", five.map(m => m.stateLabel), "pending:", missed.pending())
  assert.equal(five.length, 5)
  assert.equal(missed.pending(), 1, "five missed transitions must yield one current result")
  missed.resume()
  assert.deepEqual(shown.map(m => [m.name, m.stateLabel]), [["back", "Working"]])

  const { replayResult } = await import("../../src/web/effects/replay-result.ts")
  const other = { ...previous, id: "b/7", project: "b", state: "paused" as const }
  const records: Quest = { ...previous, title: "Current lamp", events: [{ at: 1, what: "taken" }],
    questions: [{ id: "open", n: 1, at: 2, who: "leader", thread: "fixture", server: "fixture", about: "other",
      state: "open", kind: "asked", parts: [{ text: "Keep me", choices: [] }] }] }
  const before = structuredClone(records)
  const current = new Map<string, Quest>([[records.id, records], [other.id, other]])
  const launches: MomentDetail[] = []
  const results = createReplay(m => { launches.push(m); return true }, () => true, () => false,
    (m, away) => replayResult(m, current.get(m.questId!), away))
  results.push({ name: "judge", questId: "removed" })
  results.push({ name: "judge", questId: work.id, project: work.project })
  results.push({ name: "judge", questId: other.id, questN: 7, project: other.project })
  results.push({ name: "asks", questId: work.id, stateLabel: "Question requested", captionOnly: true })
  for (const name of ["vein", "task", "streak", "wound", "level"] as const)
    results.push({ name, questId: work.id, stateLabel: "Done" })
  results.resume()
  assert.deepEqual(launches.map(m => [m.questId, m.stateLabel, m.captionOnly, m.questTitle]),
    [["a/7", "Question requested", true, "Current lamp"]])
  assert.equal(replayResult(five.at(-1)!, records, true)?.stateLabel, "Working", "an older question cannot mask later work")
  assert.deepEqual(records, before, "history and the open decision must survive selection")
  assert.equal(replayResult({ name: "judge", questId: work.id, project: "b" }, records, true), undefined)
  for (let i = 0; i < 2; i++) results.push({ name: "wound", questId: work.id })
  tick(700)
  tick(700)
  tick(700)
  assert.deepEqual(launches.map(m => m.stateLabel ?? m.name), ["Question requested", "Paused", "wound", "wound"])
  results.pause()
  results.push({ name: "level", questId: work.id })
  results.push({ name: "healed", questId: work.id })
  results.resume()
  tick(700)
  assert.equal(launches.at(-1)?.name, "healed")
  assert.equal(timers.size, 0)
  const delayed: string[] = []
  let mounted = false
  const drain = createReplay(m => { delayed.push(m.name); return true }, () => mounted)
  drain.push({ name: "judge", questId: "first" })
  drain.push({ name: "taken", questId: "second" })
  drain.resume()
  drain.push({ name: "back", questId: "first" })
  drain.push({ name: "back", questId: "first" })
  mounted = true
  drain.resume()
  tick(700)
  tick(700)
  assert.deepEqual(delayed, ["back", "taken", "back"])
  now = 0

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

  // Layout and first paint take time even when the browser timer fires on time.
  const times: number[] = []
  const painted = createReplay(() => {
    times.push(now)
    now += 180
    return true
  }, () => true)
  painted.push({ name: "back", questId: "one" })
  painted.push({ name: "judge", questId: "two" })
  painted.resume()
  tick(519)
  assert.equal(times.length, 1)
  tick(1)
  assert.deepEqual(times, [times[0]!, times[0]! + 700], "first paint time extended replay spacing")
  assert.equal(timers.size, 0)
} finally {
  Object.assign(globalThis, originals)
  if (clock) Object.defineProperty(performance, "now", clock)
  else Reflect.deleteProperty(performance, "now")
}
console.log("Replay preserves repeated moments, launch order and 700 ms spacing across pauses and readiness changes.")
