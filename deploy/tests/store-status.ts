import assert from "node:assert/strict"
import { createStoreStatus, type StoreStatus } from "../../src/store-status.ts"

let now = 0
const alarms = new Set<() => void>()
const delays: number[] = []
const status = createStoreStatus({
  now: () => now,
  alarm(ms, run) {
    alarms.add(run)
    delays.push(ms)
    return () => { alarms.delete(run) }
  },
})
const frames: { at: number; ownerOnly: boolean; value: StoreStatus }[] = []
status.listen(ownerOnly => frames.push({ at: now, ownerOnly, value: status.read(true) }))
const healthy = { kind: "terrascale", ok: true }
const failed = { ...healthy, ok: false, why: "owner only" }
assert.deepEqual(status.read(false), { kind: "memory", ok: true })
status.observe(healthy)
status.observe(failed)
const stale = [...alarms][0]!
assert.deepEqual(status.read(false), { kind: "terrascale", ok: false, checking: true })
assert.deepEqual(status.read(true), { ...failed, checking: true })
now = 2_999
status.observe(healthy)
assert.equal(alarms.size, 0)
assert.deepEqual(status.read(true), healthy)
// Recovery and the next failure can both happen between the old 3 s polling ticks.
now = 3_000
status.observe(failed)
stale()
assert.equal(alarms.size, 1)
now = 5_999
status.observe(failed)
assert.equal(frames.length, 4)
const fire = () => {
  const next = [...alarms][0]!
  alarms.delete(next)
  next()
}
fire() // Early timer. One more millisecond must pass.
assert.equal(status.read(false).checking, true)
assert.deepEqual(delays, [3_000, 3_000, 1])
now = 6_000
fire()
assert.deepEqual(status.read(true), failed)
assert.deepEqual(status.read(false), { kind: "terrascale", ok: false })
assert.equal(alarms.size, 0)
now += 12 * 60_000
status.observe(failed)
assert.equal(frames.length, 5)
status.observe({ ...failed, why: "another owner detail" })
assert.equal(frames.at(-1)?.ownerOnly, true)
assert.deepEqual(status.read(false), { kind: "terrascale", ok: false })
status.observe(healthy)
status.observe(healthy)
assert.equal(frames.length, 7)
assert.deepEqual(status.read(true), healthy)
assert.equal(frames.at(-1)?.ownerOnly, false)
console.log("Elapsed ms", frames.map(frame => frame.at).join(", "), "timer delays", delays.join(", "))
console.log("New incident restarts grace, duplicate retries do not. One persistent warning, owner detail hidden, recovery immediate.")
