/** Exercise the real manual dispatch and Take back paths with in-memory history and no remote work. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Routine } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-thread-retention-")
process.env.HOME = process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = home + "/t3"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

const { all, get, openStore, save } = await import("../../src/store.ts")
await openStore()
const { runNow, scheduleHooks, takeBack } = await import("../../src/schedules.ts")
const { pruneRoutines } = await import("../../src/care.ts")
const { recoveries, slotStatus } = await import("../../src/schedule-recovery.ts")
const { byAgent } = await import("../../src/servers.ts")
const history = () => all("routine").filter(r => r.kind === "threads")
let now = Date.now()
Date.now = () => now
scheduleHooks.clearThreads = async () => ({ changes: ["Nothing to clear."] })
async function fresh() {
  now++
  const r = runNow("threads") as Routine
  assert.equal(get("routine", r.id)?.state, "running")
  for (let i = 0; i < 100 && get("routine", r.id)?.state === "running"; i++) await Bun.sleep(1)
  assert.equal(get("routine", r.id)?.state, "done")
  return r.id
}

const ids: string[] = []
for (let i = 0; i < 65; i++) ids.push(await fresh())
console.log("65 empty manual cleanups; retained", history().length, "running", history().filter(r => r.state === "running").length)
assert.equal(history().length, 40)
assert.deepEqual(history().map(r => r.id), ids.slice(-40))
assert.equal(history().filter(r => r.state === "running").length, 0)

const item = (thread: string) => ({ server: "alpha", title: thread, thread })
const record = (id: string, fields: Partial<Routine>) => save("routine", {
  id, project: "", kind: "threads", manual: true, at: ++now, state: "failed", ...fields,
})
save("server", { id: "alpha", on: true, ssh: "alpha.invalid" })
record("pending", { pendingThread: item("unknown") })
record("restore", { state: "done", threads: [item("a"), item("b")] })
const calls: string[] = []
byAgent.run = async (_, script, env) => {
  assert.ok(script.includes("thread unsettle"))
  calls.push(env.ID!)
  const ok = calls.length !== 2
  return { ok, out: "", err: ok ? "" : "busy" }
}
assert.deepEqual((await takeBack("restore")).threads, [item("b")])
const waiting = record("waiting", { state: "interrupted", retryAt: now + 60_000,
  threadProgress: { root: "waiting", completed: ["host-a"] } })
const active = record("active", { state: "running", resumes: waiting.id, slot: waiting.at, threadProgress: waiting.threadProgress })
const first = record("first", { why: "First failure" })
const second = record("second", { slot: first.at, resumes: first.id, restartAttempt: 1, why: "Second failure" })
for (let i = 0; i < 39; i++) record("later-" + i, { slot: first.at - i - 10 })
const prune = () => pruneRoutines("", "threads")
prune()
assert.equal(get("routine", second.id), second, "40th record")
assert.equal(get("routine", first.id), first, "41st record closes the retry budget")
assert.equal(get("routine", active.id), active)
assert.equal(get("routine", waiting.id), waiting)
assert.equal(recoveries().length, 0)
save("routine", { ...active, state: "interrupted", retryAt: now + 60_000 })
prune()
assert.deepEqual(recoveries().map(job => job.source.id), [active.id])
assert.deepEqual(get("routine", active.id)?.threadProgress, waiting.threadProgress)
assert.equal(slotStatus("", "threads", first.at), "gave-up")
assert.deepEqual(get("routine", "pending")?.pendingThread, item("unknown"))
assert.deepEqual(get("routine", "restore")?.threads, [item("b")])

for (let i = 0; i < 45; i++) await fresh()
assert.equal(history().length, 42, "only pending settlement and remaining Take back exceed the window")
assert.equal(get("routine", active.id), undefined, "later success retires the wait")
assert.deepEqual(get("routine", "pending")?.pendingThread, item("unknown"))
assert.equal((await takeBack("restore")).state, "undone")
assert.deepEqual(calls, ["a", "b", "b"])
await fresh()
assert.equal(history().length, 41)
assert.equal(get("routine", "restore"), undefined)
assert.ok(["a", "b"].every(id => get("schedule", "threads")?.keep?.includes(id)))
console.log("Cutoff evidence, recovery, pending settlement and partial Take back survived pruning. Only the remaining thread was retried.")
