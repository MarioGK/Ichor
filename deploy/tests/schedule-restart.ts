/** A restart loses the in-process promises. Only the real routine and schedule documents survive. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { fakeTs } from "../fake-ts.ts"
import type { Routine, ScheduleId } from "../../src/types.ts"

const child = process.argv[2] === "--restart"
const home = child ? process.argv[3]! : mkdtempSync("/tmp/ichor-schedule-restart-")
process.env.HOME = process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = home + "/t3"
delete process.env.TS_KEY_FILE
const minute = 60_000
const six = Date.parse("2026-12-26T06:00:00Z")
let now = six
const realNow = Date.now
const ts = child ? undefined : fakeTs()
if (ts) Object.assign(process.env, ts.env)
Date.now = () => now
if (!child) {
  process.on("exit", () => rmSync(home, { recursive: true, force: true }))
  const seed = Bun.spawn([process.execPath, import.meta.path, "--restart", home], { stderr: "inherit", env: { ...process.env } })
  assert.equal(await seed.exited, 0)
}

const { all, get, newId, openStore, remove, save, settled, show } = await import("../../src/store.ts")
await openStore()
const { begin, care, careTransport } = await import("../../src/care.ts")
const { byAgent } = await import("../../src/servers.ts")
const { ensureDefaults, look, runNow, scheduleHooks, setSchedule } = await import("../../src/schedules.ts")
const schedule = (id: ScheduleId) => get("schedule", id)!
const runs = (kind: Routine["kind"], project = "") => all("routine").filter(r => r.kind === kind && r.project === project)
const last = (kind: Routine["kind"], project = "") => runs(kind, project).at(-1)!
const when = { days: [0, 1, 2, 3, 4, 5, 6], at: "06:00" }
const thread = { server: "alpha", thread: "one", title: "Finished" }
if (child) {
  ensureDefaults(now - minute)
  setSchedule({ id: "memory", on: false })
  setSchedule({ id: "learn", on: false })
  setSchedule({ id: "threads", on: true, when, tz: "UTC" }, now - minute)
  save("schedule", { ...schedule("threads"), slot: six, next: six + 86_400_000 })
  // A running record from before slots were stored on routines.
  save("routine", { id: "legacy", project: "", kind: "threads", at: now, state: "running",
    threads: [thread], pendingThread: { ...thread, thread: "two" } })
  care()
  Date.now = realNow
  await settled()
  process.exit(0)
}

const interrupted = last("threads")
assert.equal(interrupted.state, "interrupted", "The old clock marks a cut-off cleanup as failed")
assert.equal(interrupted.why, "Ichor restarted during this run.")
assert.equal(interrupted.ended, six)
assert.deepEqual(interrupted.threads, [thread])
assert.equal(interrupted.pendingThread?.thread, "two")
const due = interrupted.retryAt!
assert.ok(due > now && due <= now + 5 * minute)
now = due - 1
care()
assert.equal(last("threads").retryAt, due)
let cleanup: "hold" | "fail" | "done" = "done"
const launches: Routine[] = []
let held = Promise.withResolvers<Partial<Routine>>()
async function cutProcess() {
  care()
  held.resolve({ changes: ["Late callback"] })
  await Bun.sleep(0)
  held = Promise.withResolvers<Partial<Routine>>()
}
scheduleHooks.clearThreads = async r => {
  launches.push(r)
  if (cleanup === "hold") return held.promise
  if (cleanup === "fail") throw new Error("The server is offline.")
  return { changes: ["Cleared one thread."] }
}
await look()
assert.equal(launches.length, 0)
now = due
await Promise.all([look(), look()])
assert.equal(launches.length, 1)
assert.equal(last("threads").slot, six)
assert.equal(last("threads").resumes, "legacy")
assert.deepEqual(last("threads").threadProgress, { root: "legacy", completed: [] })
assert.equal(last("threads").manual, false)
assert.equal(last("threads").restartAttempt, 1)
assert.equal(last("threads").state, "done")
assert.equal(schedule("threads").said, "Cleared one thread.")
assert.equal(schedule("threads").last, due)
assert.deepEqual(get("routine", "legacy"), interrupted)
console.log("Reopened the store during the wait. One timed cleanup recovered at", new Date(due).toISOString())

// Each held hook models a killed process. No callback from it can finish the next attempt.
for (const end of ["restart", "failure"] as const) {
  now += 86_400_000
  const slot = now - (now - six) % 86_400_000
  cleanup = "hold"
  void look()
  for (let attempt = 0; attempt <= 3; attempt++) {
    const running = last("threads")
    assert.equal(running.state, "running")
    assert.equal(running.slot, slot)
    assert.equal(running.restartAttempt, attempt)
    assert.throws(() => runNow("threads"), /already/)
    await look()
    assert.equal(last("threads").id, running.id)
    now += 1000
    await cutProcess()
    const cut = last("threads")
    if (attempt === 3) break
    assert.equal(cut.state, "interrupted")
    assert.ok(cut.retryAt! <= now + 5 * minute)
    now = cut.retryAt!
    if (attempt === 2 && end === "failure") {
      cleanup = "fail"
      await look()
      break
    }
    void look()
  }
  const terminal = last("threads")
  assert.equal(terminal.state, "failed")
  assert.equal(terminal.retryAt, undefined)
  assert.equal(terminal.restartAttempt, 3)
  assert.equal(terminal.why, end === "restart" ? "Ichor restarted during this run." : "The server is offline.")
  assert.equal(schedule("threads").said, "Failed: " + terminal.why)
  now += 10 * minute
  care()
  await look()
  assert.deepEqual(launches.filter(r => r.slot === slot).map(r => r.restartAttempt), [0, 1, 2, 3])
  console.log("Stopped after recovery 3.", terminal.why)
}

setSchedule({ id: "threads", on: false })
cleanup = "hold"
const manual = runNow("threads") as Routine
assert.equal(manual.slot, now)
assert.equal(manual.manual, true)
await cutProcess()
now = last("threads").retryAt!
cleanup = "done"
await look()
assert.equal(last("threads").manual, true)
assert.equal(last("threads").slot, manual.slot)
assert.equal(last("threads").state, "done")
assert.equal(schedule("threads").said, "Cleared one thread.")

// A separate Run now failure must not consume or cancel the pending slot.
now += minute
cleanup = "hold"
runNow("threads")
await cutProcess()
const pending = last("threads")
now++
cleanup = "fail"
runNow("threads")
await Bun.sleep(0)
assert.equal(last("threads").state, "failed")
now = pending.retryAt!
cleanup = "done"
await look()
assert.equal(last("threads").slot, pending.slot)
assert.equal(last("threads").restartAttempt, 1)
assert.equal(last("threads").state, "done")

// An explicit success while the clock is waiting supersedes that wait.
now += minute
cleanup = "hold"
runNow("threads")
await cutProcess()
const stale = last("threads")
now++
cleanup = "done"
runNow("threads")
await Bun.sleep(0)
const count = launches.length
now = stale.retryAt!
await look()
assert.equal(launches.length, count)
assert.equal(last("threads").state, "done")

const model = "a/b:low"
const project = (id: string, auto: boolean) => save("project", {
  id, name: id, url: "https://example.invalid/test", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: model, helper: model, party: model, leader: model, judge: model }, care: auto,
  memory: [{ id: "one", text: "First", at: 1 }, { id: "two", text: "Second", at: 2 }],
})
const server = save("server", { id: "alpha", ssh: "alpha.invalid", on: true })
function room() {
  show("server", { ...server, load: { at: now, online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } })
}
const off = project("off", false)
const auto = project("automatic", true)
const fails = project("ordinary", true)
save("quest", { id: "source", project: off.id, n: 1, title: "Learn", goal: "Test", state: "delivered", round: 1, at: now - minute, ended: now })
// The real care entry point must save identity before its first folder read returns.
room()
const direct = project("direct", false)
const first = begin(direct, "tidy")
assert.equal(first.routine.manual, true)
assert.equal(first.routine.slot, now)
assert.equal(first.routine.restartAttempt, 0)
care()
await first.done
assert.equal(last("tidy", direct.id).state, "interrupted")
save("project", { ...direct, archived: now })

let hold = true
scheduleHooks.begin = (p, kind, opts) => {
  const routine = save("routine", { id: newId(), project: p.id, kind, state: "running", ...opts, at: now })
  if (p.id === fails.id) {
    return { routine, done: Promise.resolve(save("routine", { ...routine, state: "failed", ended: now, why: "No answer." })) }
  }
  const done = hold ? new Promise<never>(() => {}) :
    Promise.resolve(save("routine", { ...routine, state: "done", ended: now, changes: ["Finished " + kind] }))
  return { routine, done }
}
now = six + 3 * 86_400_000
setSchedule({ id: "memory", on: true, tz: "UTC", when }, now - minute)
room()
void look()
const learning = runNow("learn", off.id) as Routine
assert.equal(learning.state, "running")
assert.equal(learning.manual, true)
assert.equal(last("tidy", auto.id).manual, false)
assert.throws(() => runNow("memory", auto.id), /already/)
await Bun.sleep(0)
care()
// The ordinary retry is independent of the restart deadline.
now++
await look()
assert.equal(runs("tidy", fails.id).length, 2)
now = last("tidy", auto.id).retryAt!
hold = false
show("server", { ...server, on: false })
await look()
assert.equal(runs("tidy", auto.id).length, 1)
assert.equal(runs("improve", off.id).length, 1)
room()
await Promise.all([look(), look()])
await look()
for (const [kind, pid, id] of [["tidy", auto.id, "memory"], ["improve", off.id, "learn"]] as const) {
  const recovered = last(kind, pid)
  assert.equal(recovered.state, "done")
  assert.equal(recovered.restartAttempt, 1)
  assert.equal(recovered.slot, runs(kind, pid)[0]!.slot)
  assert.equal(recovered.manual, pid === off.id)
  assert.equal(runs(kind, pid).length, 2)
  assert.equal(schedule(id).last, now)
  assert.equal(schedule(id).said, "Finished " + kind)
}
assert.deepEqual(runs("tidy", fails.id).map(r => r.state), ["failed", "failed"])
console.log("Recovered memory and manual learning with care off. Another workspace failed exactly twice.")

setSchedule({ id: "memory", on: false })
now += minute
const attached = save("routine", { id: "survivor", state: "running", kind: "improve", project: off.id, at: now,
  run: { server: server.id, thread: "survivor", model, started: now, link: "" } })
save("schedule", { ...schedule("learn"), said: "Failed: old reason" })
let reads = 0
const firstPoll = Promise.withResolvers<void>()
careTransport.delay = () => firstPoll.promise
const settledResults: (Routine["state"] | undefined)[] = []
byAgent.run = async (_, script) => {
  if (script.includes("thread show")) {
    reads++
    return { ok: true, err: "", out: JSON.stringify({
      thread: { status: "completed", link: "" }, messages: [{ role: "assistant", text: '{"changes":[]}' }],
    }) }
  }
  if (script.includes("thread settle")) {
    settledResults.push(ts?.get<Routine>("routine", attached.id)?.state)
    return { ok: true, err: "", out: "" }
  }
  throw new Error("Unexpected external operation")
}
care()
await look()
assert.throws(() => runNow("learn", off.id), /already/)
firstPoll.resolve()
// The write queue uses Date.now for its batch deadline. Let it confirm the
// recovered result before T3 settles the thread and the scheduler reports it.
for (let i = 0; i < 100 && schedule("learn").said?.startsWith("Failed"); i++) {
  await Bun.sleep(50)
  if (get("routine", attached.id)?.state === "done") now += 50
}
assert.equal(reads, 1)
assert.deepEqual(settledResults, ["done"])
assert.equal(get("routine", attached.id)?.state, "done")
assert.equal(last("improve", off.id).id, attached.id)
assert.equal(get("routine", attached.id)?.ended, attached.at)
assert.equal(schedule("learn").last, attached.at)
assert.ok(!schedule("learn").said?.startsWith("Failed"))
console.log("The surviving agent finished once and replaced the old failure.")

// Replay the two stored December failures in isolation, then try both ways of clearing the warning.
for (const r of runs("threads")) remove("routine", r.id)
const why = "Ichor was restarted before the agent began."
const december = [six, six + 3 * minute].map(at => save("routine", {
  id: newId(), project: "", kind: "threads", state: "failed", at, ended: at, why,
}))
for (const manual of [false, true]) {
  now += 86_400_000
  save("schedule", { ...schedule("threads"), on: true, from: six - minute, slot: six, last: six + 3 * minute, said: "Failed: " + why })
  if (manual) {
    runNow("threads")
    await Bun.sleep(0)
  } else await look()
  assert.equal(last("threads").manual, manual)
  assert.equal(last("threads").state, "done")
  assert.equal(schedule("threads").last, now)
  assert.equal(schedule("threads").said, "Cleared one thread.")
  for (const old of december) assert.deepEqual(get("routine", old.id), old)
  if (!manual) remove("routine", last("threads").id)
  console.log(manual ? "Run now" : "Automatic cleanup", "replaced the warning and kept both December failures.")
}

await ts?.close()
process.exit(0)
