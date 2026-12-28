/** Quest receipts survive a process exit without consuming a Clear away threads slot. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"

const child = process.argv[2] === "--submit"
const home = child ? process.argv[3]! : mkdtempSync(join(tmpdir(), "ichor-quest-history-"))
process.env.HOME = process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = join(home, ".t3")
delete process.env.TS_KEY_FILE
const remote = child ? undefined : fakeTs()
if (remote) {
  process.on("exit", () => rmSync(home, { recursive: true, force: true }))
  Object.assign(process.env, remote.env)
  const proc = Bun.spawn([process.execPath, import.meta.path, "--submit", home], {
    env: process.env, stdout: "inherit", stderr: "inherit",
  })
  assert.equal(await proc.exited, 42)
}
assert.equal(process.env.TS_KEY, "fake-ts-key")
assert.ok(process.env.TS_URL?.startsWith("http://127.0.0.1:"))
const { all, get, openStore, save, settled } = await import("../../src/store.ts")
await openStore()
const { byAgent } = await import("../../src/servers.ts")
const { prepareSettlement, recoverQuestThreads, settleQuestThread, withQuestThread } = await import("../../src/thread-pending.ts")
const { takeBackThreads } = await import("../../src/threads.ts")
const { recoveries, slotStatus } = await import("../../src/schedule-recovery.ts")
const { scheduleStatus } = await import("../../src/web/schedule-status.ts")
const item = (thread: string, server = "alpha") => ({ server, thread, title: "[Q1] Finished" })
const history = () => all("routine").filter(r => r.lifecyclePending)
const schedule = () => get("schedule", "threads")!
const submit = (id: string, server = "alpha", valid = () => true) =>
  withQuestThread(server, id, () => settleQuestThread(item(id, server), valid))
const ok = (out = "") => ({ ok: true, out, err: "" })
const failure = { ok: false, out: "", err: "temporarily offline" }
if (child) {
  for (const id of ["alpha", "alias"]) save("server", { id, ssh: "alpha.invalid", on: true })
  const now = Date.now()
  save("schedule", { id: "threads", tz: "UTC", when: { every: 30, days: [1] }, on: true,
    from: now - 5000, slot: now - 1000, next: now + 10000, last: now - 2000 })
  save("routine", { id: "retry", kind: "threads", project: "", at: now - 1000, state: "interrupted",
    slot: now - 1000, retryAt: now, restartAttempt: 1, manual: false })
  // Exercise the shared history API before calling any new settlement helpers on the old engine.
  const receipt = { id: "restored", kind: "threads" as const, project: "", at: now, state: "undone" as const,
    lifecyclePending: [], threads: [item("restored")] }
  const status = scheduleStatus("threads", schedule(), [...all("routine"), receipt], [])
  assert.equal(status.retryAt, now, "Taking back a quest receipt must leave the scheduled retry visible")
  assert.equal(status.threadHistory?.byId.get(receipt.id)?.status, "undone")
  // Even shared schedule metadata cannot turn a lifecycle receipt into a recovery.
  for (const metadata of [{ slot: now - 1000, manual: false }, { resumes: "retry" },
    { threadProgress: { root: "retry", completed: [] } }]) {
    const completed = { ...receipt, ...metadata, state: "done" as const }
    const mixed = scheduleStatus("threads", schedule(), [...all("routine"), completed], [])
    assert.equal(mixed.retryAt, now)
    assert.equal(mixed.threadHistory?.byId.get("retry")?.status, "waiting")
    assert.equal(mixed.threadHistory?.byId.get(completed.id)?.rootId, completed.id)
    assert.equal(mixed.threadHistory?.byId.get(completed.id)?.status, "done")
  }
  await settled()
  byAgent.run = async (_, script) => {
    if (script.includes("thread settle")) process.exit(42)
    return failure
  }
  await submit("crash")
  throw new Error("Expected exit during settlement")
}

const initial = structuredClone(schedule())
const closed = new Set(["crash"])
const submissions: string[] = []
let offline = true, refuse = true
byAgent.run = async (_, script, env) => {
  const id = env.ID!
  if (script.includes("thread show")) {
    if (offline && (id === "crash" || id === "lost")) return failure
    return ok(JSON.stringify({ thread: { threadId: id, settled: closed.has(id) } }))
  }
  if (script.includes("thread unsettle")) {
    if (refuse && id === "two") return failure
    closed.delete(id)
    return ok()
  }
  if (script.includes("thread settle")) {
    submissions.push(id)
    closed.add(id)
    return id === "lost" ? failure : ok()
  }
  return failure
}
assert.deepEqual(history()[0]?.lifecyclePending, [item("crash")])
await recoverQuestThreads()
assert.equal((await submit("crash")).unsure, true)
assert.equal((await submit("lost")).unsure, true)
assert.equal(history().flatMap(r => r.lifecyclePending!).length, 2)
assert.deepEqual(submissions, ["lost"])
offline = false
await Promise.all([recoverQuestThreads(), recoverQuestThreads()])
assert.deepEqual(history().flatMap(r => r.threads!).map(x => x.thread).sort(), ["crash", "lost"])
assert.equal((await submit("invalid", "alpha", () => {
  assert.ok(history().some(r => r.lifecyclePending?.some(x => x.thread === "invalid")))
  return false
})).ok, false)
save("schedule", { ...initial, on: false })
assert.equal((await submit("disabled")).ok, false)
save("schedule", initial)
const results = await Promise.all([submit("one"), submit("two"), submit("one", "alias")])
assert.ok(results.every(x => x.ok))
assert.deepEqual(submissions.sort(), ["lost", "one", "two"])
assert.equal(history().length, 1)
assert.equal(history()[0]!.threads?.length, 4)
assert.deepEqual(history()[0]!.lifecyclePending, [])
assert.deepEqual(schedule(), initial)
assert.equal(slotStatus("", "threads", initial.slot!), "recovering")
assert.equal(recoveries()[0]?.launch.restartAttempt, 2)
assert.equal(scheduleStatus("threads", initial, all("routine"), []).retryAt, initial.slot! + 1000)
assert.ok(history().every(r => r.state === "done" && r.slot === undefined && r.restartAttempt === undefined))

const run = save("routine", { id: "scheduled", kind: "threads", state: "running", project: "", at: Date.now() })
{
  using duplicate = await prepareSettlement(run.id, item("one", "alias"))
  assert.equal((await duplicate.settle()).ok, false)
  assert.equal(get("routine", run.id)?.pendingThread, undefined)
}
let overlap: ReturnType<typeof submit>
{
  using scheduled = await prepareSettlement(run.id, item("overlap"))
  overlap = submit("overlap", "alias")
  assert.equal((await scheduled.settle()).ok, true)
}
assert.equal((await overlap).ok, true)
assert.equal(submissions.filter(x => x === "overlap").length, 1)
assert.deepEqual(get("routine", run.id)?.threads, [item("overlap")])
const restoring = takeBackThreads(history()[0]!)
assert.equal(takeBackThreads(history()[0]!), restoring)
const partial = await restoring
assert.deepEqual(partial.threads, [item("two")])
assert.deepEqual(new Set(schedule().keep), new Set(["one", "crash", "lost"]))
assert.equal((await submit("one", "alias")).ok, false)
refuse = false
assert.equal((await takeBackThreads(partial)).state, "undone")
await settled()
assert.deepEqual(new Set(remote!.get<{ keep: string[] }>("schedule", "threads")?.keep), new Set(["one", "two", "crash", "lost"]))
assert.deepEqual(schedule(), { ...initial, keep: schedule().keep })
assert.equal(recoveries()[0]?.launch.restartAttempt, 2)
console.log("Restart, uncertainty, duplicate events, scheduled overlap, partial Take back and durable protection passed.")
await remote?.close()
process.exit(0)
