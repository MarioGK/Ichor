/** Only the store survives each deployment. Exercise the clock, manual entry, drain and startup together. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { fakeTs } from "../fake-ts.ts"
import type { Routine } from "../../src/types.ts"

const phase = process.argv[2]
if (!phase) {
  const home = mkdtempSync("/tmp/ichor-thread-progress-")
  const ts = fakeTs()
  try {
    for (let i = 0; i <= 6; i++) {
      const child = Bun.spawn([process.execPath, import.meta.path, String(i)], {
        stdout: "inherit", stderr: "inherit",
        env: { ...process.env, ...ts.env, HOME: home, ICHOR_HOME: home, T3CODE_HOME: home + "/t3" },
      })
      assert.equal(await child.exited, 0, "Process " + i)
    }
    const runs = ts.docs<Routine>("routine")
    assert.equal(runs.filter(r => r.pausedForDeploy).length, 5)
    assert.equal(runs.filter(r => r.id.startsWith("old-")).length, 45)
    console.log("Five deployments, one failed recovery and one completion kept every checkpoint and original settlement.")
    console.log("The overdue slot ran once. Genuine failures stopped after two tries. Late callbacks could not overlap recovery.")
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}

delete process.env.TS_KEY_FILE
const pass = Number(phase)
const minute = 60_000
const slot = Date.parse("2026-12-27T17:00:00Z")
const clock = Date.now
const started = clock()
let now = slot + [0, 1, 2, 3, 4, 31, 37][pass]! * minute
// Advance the write queue's real deadlines even while the schedule clock is controlled.
Date.now = () => now + clock() - started
const { all, get, openStore, save, settled } = await import("../../src/store.ts")
const { care } = await import("../../src/care.ts")
const { ensureDefaults, setSchedule, runNow, scheduleHooks, look, drainSchedules, takeBack } = await import("../../src/schedules.ts")
await openStore()
const item = { server: "missing", thread: "saved", title: "Already settled" }
const pending = { ...item, thread: "uncertain" }
const history = () => all("routine").filter(r => r.kind === "threads")
const attempts = () => history().filter(r => r.slot === slot).sort((a, b) => a.at - b.at)
if (!pass) {
  ensureDefaults(now - 1000)
  setSchedule({ id: "threads", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], every: 30 } }, now - 1000)
  for (let i = 0; i < 45; i++) {
    save("routine", { id: "old-" + i, kind: "threads", project: "", at: i, state: "done", threads: [item] })
  }
}
care()
assert.equal(attempts().length, pass)
const before = attempts().at(-1)
const gate = Promise.withResolvers<Partial<Routine>>()
let calls = 0
scheduleHooks.clearThreads = () => { calls++; return gate.promise }
if (pass === 6) {
  assert.equal(before?.state, "failed")
  assert.equal(before?.why, "Inspection failed")
  await look(before!.ended! + 5 * minute - 1)
  assert.equal(calls, 0)
}
const tick = look(now)
const r = attempts().at(-1)!
assert.equal(r.state, "running")
assert.equal(r.manual, false)
assert.equal(r.restartAttempt, pass === 6 ? 1 : 0)
assert.equal(r.resumes, before?.id)
const keys = (count: number) => Array.from({ length: count }, (_, i) => "unit-" + i)
assert.deepEqual(r.threadProgress, { root: attempts()[0]!.id, completed: keys(pass) })
assert.equal(r.pendingThread, undefined)
assert.equal(r.threads, undefined)
assert.deepEqual(get("routine", "old-0")?.threads, [item])
await look(now)
assert.throws(() => runNow("threads"), /already/)
assert.equal(calls, 1)
assert.equal(history().filter(x => x.state === "running").length, 1)

const { checkpoint, completed } = await import("../../src/thread-progress.ts")
const work = keys(7).filter(key => !completed(r.id, key))
assert.deepEqual(work, keys(7).slice(pass))
const key = work[0]!
const writing = checkpoint(r.id, key)
if (!pass) save("routine", { ...get("routine", r.id)!, pendingThread: pending, threads: [item] })
await Promise.all([writing, checkpoint(r.id, key)])
assert.deepEqual(get("routine", r.id)?.threadProgress?.completed, keys(pass + 1))
const first = () => get("routine", attempts()[0]!.id)!
assert.deepEqual(first().pendingThread, pending)
assert.deepEqual(first().threads, [item])
if (pass < 5) {
  await drainSchedules(1)
  await assert.rejects(checkpoint(r.id, "late"), /no longer/)
  gate.resolve({ changes: ["Late success"] })
  await tick
  const cut = get("routine", r.id)!
  assert.equal(cut.state, "interrupted")
  assert.equal(cut.pausedForDeploy, true)
  assert.equal(cut.changes, undefined)
  assert.throws(() => runNow("threads"), /restart/)
} else if (pass === 5) {
  gate.reject(new Error("Inspection failed"))
  await tick
  assert.equal(get("routine", r.id)?.state, "failed")
} else {
  gate.resolve({ changes: ["Completed"] })
  await tick
  assert.equal(attempts().length, 7)
  assert.equal(get("routine", r.id)?.state, "done")
  assert.deepEqual(attempts().map(x => x.threadProgress?.completed), keys(7).map((_, i) => keys(i + 1)))
  const { reconcileAll } = await import("../../src/thread-pending.ts")
  await reconcileAll()
  assert.deepEqual(first().pendingThread, pending)
  await assert.rejects(takeBack(r.id), /no settled threads/)
  const { byAgent } = await import("../../src/servers.ts")
  const restored: string[] = []
  save("server", { id: item.server, on: true, ssh: "test.invalid" })
  byAgent.run = async (_, script, env) => {
    if (script.includes("thread show")) {
      return { ok: true, out: JSON.stringify({ thread: { threadId: env.ID, settled: true } }), err: "" }
    }
    if (!script.includes("thread unsettle")) throw new Error("Unexpected operation")
    restored.push(env.ID!)
    return { ok: true, out: "", err: "" }
  }
  await reconcileAll()
  assert.deepEqual(first().threads, [item, pending])
  assert.equal(first().pendingThread, undefined)
  await takeBack(first().id)
  assert.deepEqual(restored, [item.thread, pending.thread])
  assert.deepEqual(first().threads, [])
  assert.equal(first().state, "interrupted")
  assert.deepEqual(first().threadProgress?.completed, keys(1))
  const launches: Routine[] = []
  scheduleHooks.clearThreads = async x => {
    launches.push(x)
    if (x.slot === slot + 60 * minute) throw new Error("Offline")
    return { changes: ["Next slot"] }
  }
  await Promise.all([look(now), look(now)])
  await look(now)
  assert.deepEqual(launches.map(x => x.slot), [slot + 30 * minute])
  assert.deepEqual(launches[0]!.threadProgress, { root: launches[0]!.id, completed: [] })
  now = slot + 60 * minute
  for (let i = 0; i < 4; i++) await look(now + i * 5 * minute)
  assert.equal(launches.length, 3)
  assert.equal(launches[2]!.resumes, launches[1]!.id)
  assert.equal(launches.filter(x => get("routine", x.id)?.state === "failed").length, 2)

  setSchedule({ id: "threads", on: false })
  now += 20 * minute
  const late = Promise.withResolvers<Partial<Routine>>()
  scheduleHooks.clearThreads = () => late.promise
  const manual = runNow("threads") as Routine
  await checkpoint(manual.id, "manual")
  care()
  now = get("routine", manual.id)!.retryAt!
  await look(now)
  assert.throws(() => runNow("threads"), /already/)
  assert.equal(history().filter(x => x.manual).length, 1)
  late.resolve({ changes: ["Stale"] })
  await Bun.sleep(0)
  assert.equal(get("routine", manual.id)?.state, "interrupted")
  scheduleHooks.clearThreads = async x => { launches.push(x); return {} }
  await Promise.all([look(now), look(now)])
  const last = launches.at(-1)!
  assert.equal(last.manual, true)
  assert.equal(last.slot, manual.slot)
  assert.equal(last.resumes, manual.id)
  assert.deepEqual(last.threadProgress, { root: manual.id, completed: ["manual"] })
  assert.equal(get("schedule", "threads")?.on, false)
}
await settled()
Date.now = clock
process.exit(0)
