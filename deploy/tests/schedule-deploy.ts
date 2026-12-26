/** A series of graceful service restarts can pause one live cleanup and recover it without spending crash retries. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { fakeTs } from "../fake-ts.ts"
import type { Routine } from "../../src/types.ts"

const phase = process.argv[2]
if (!phase) {
  const home = mkdtempSync("/tmp/ichor-schedule-deploy-")
  const ts = fakeTs()
  try {
    for (let i = 0; i < 6; i++) {
      const res = Bun.spawn([process.execPath, import.meta.path, String(i), home], {
        stdout: "inherit", stderr: "inherit", env: { ...process.env, ...ts.env },
      })
      assert.equal(await res.exited, 0)
    }
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
  console.log("Four graceful restarts preserved the scheduled slot and pending settlement. The next process finished once with the crash budget intact. A run that finished during shutdown needed no replay.")
  process.exit(0)
}

const home = process.argv[3]!
mkdirSync(home, { recursive: true })
process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = home + "/t3"
delete process.env.TS_KEY_FILE
const slot = Date.parse("2026-12-26T06:00:00Z")
const pass = Number(phase)
const currentSlot = pass === 5 ? slot + 86_400_000 : slot
const now = currentSlot + (pass === 5 ? 0 : pass * 60_000)
const realNow = Date.now
Date.now = () => now
const { get, all, save, openStore, settled } = await import("../../src/store.ts")
const { care } = await import("../../src/care.ts")
const schedules = await import("../../src/schedules.ts")
await openStore()
const pending = { server: "alpha", thread: "uncertain", title: "Pending before restart" }
const history = () => all("routine").filter(r => r.kind === "threads")
if (!pass) {
  schedules.ensureDefaults(now - 1000)
  schedules.setSchedule({ id: "memory", on: false })
  schedules.setSchedule({ id: "learn", on: false })
  schedules.setSchedule({ id: "threads", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "06:00" } }, now - 1000)
}
care()
const before = history().length
let signal: (() => boolean) | undefined
let count = 0
schedules.scheduleHooks.clearThreads = async (r: Routine, paused?: () => boolean) => {
  count++
  signal = paused
  assert.equal(r.slot, currentSlot)
  assert.equal(r.restartAttempt, 0)
  if (pass >= 4) {
    if (pass === 5) await Bun.sleep(5)
    return { changes: ["Finished cleanup."] }
  }
  if (pass === 0) save("routine", { ...r, pendingThread: pending })
  return new Promise<never>(() => {})
}

if (pass < 4) {
  void schedules.look(now)
  assert.equal(count, 1, "Pass " + phase + JSON.stringify(history()))
  const began = performance.now()
  await schedules.drainSchedules(20)
  assert.ok(performance.now() - began < 2500, "A hung cleanup must not stall a deploy.")
  assert.equal(signal?.(), true)
  const last = history().at(-1)!
  assert.equal(last.state, "interrupted")
  assert.ok((last.retryAt ?? Infinity) <= now + 60_000)
  assert.equal(pass === 0 ? last.pendingThread?.thread : history()[0]?.pendingThread?.thread, pending.thread)
  await schedules.look(now + 60_000)
  assert.throws(() => schedules.runNow("threads"), /restart/)
  assert.equal(count, 1, "Pass " + phase + JSON.stringify(history()))
} else if (pass === 5) {
  void schedules.look(now)
  await schedules.drainSchedules(200)
  assert.equal(count, 1)
  assert.equal(history().length, before + 1)
  assert.equal(history().at(-1)!.state, "done")
  assert.equal(history().at(-1)!.pausedForDeploy, undefined)
} else {
  await Promise.all([schedules.look(now), schedules.look(now)])
  assert.equal(count, 1, "Pass " + phase + JSON.stringify(history()))
  assert.equal(history().length, before + 1)
  assert.equal(history().at(-1)!.state, "done")
  assert.equal(get("schedule", "threads")!.said, "Finished cleanup.")
  await schedules.look(now + 60_000)
  assert.equal(count, 1, "Pass " + phase + JSON.stringify(history()))
}

Date.now = realNow
await settled()
process.exit(0)
