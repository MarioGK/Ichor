/** Scheduled cleanup against a private store and a worker transport with controllable races. */
import assert from "node:assert/strict"
import { mock, spyOn } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/quests.ts"
import type { Listed } from "../../src/t3.ts"
import type { Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-thread-sweep-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, HOME: home, ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
const store = await import("../../src/store.ts")
const { get, save, listen } = store
const { byAgent } = await import("../../src/servers.ts")
const now = 2_000_000_000_000
const old = new Date(1).toISOString()
const commit = "a".repeat(40)
save("project", {
  id: "p", name: "Workspace", url: "", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})
save("schedule", { id: "threads", on: false, tz: "UTC", when: { days: [1], every: 30 }, from: now, keep: ["back"] })
for (const id of ["away", "beta", "delta", "husk", "mirror"]) {
  save("server", { id, ssh: (id === "mirror" ? "husk" : id) + ".invalid", on: true,
    quietThreads: { on: true, days: 7 }, load: { online: id === "beta" } } as Server)
}
const quest = (n: number): Kept => ({
  id: "q" + n, project: "p", n, title: "Work", goal: "Finish", state: "working", round: 1, at: 1,
})
save("quest", quest(1))
save("quest", { ...quest(2), state: "paused" })
save("quest", { ...quest(3), state: "delivered", ended: 2, cleaned: true,
  cleanup: { tries: 1, at: 2, left: [{ kind: "worktree", server: "beta", path: "/kept", why: "busy" }] } })
for (const n of [5, 6, 7, 8]) {
  save("quest", { ...quest(n), state: "delivered", ended: 2, cleaned: true,
    cleanup: { tries: 1, at: 2, left: [{ kind: "worktree", server: "beta", path: "/kept", why: "busy" }] } })
}
type Row = Listed & { branch: string; server: string }
const rows: Row[] = []
function row(server: string, threadId: string, title: string, branch: string): Row {
  const t = { threadId, server, title, branch, projectId: "t3-p", status: "completed", createdAt: old, updatedAt: old, link: "" }
  rows.push(t)
  return t
}
function task(server: string, id: string, fields: Partial<KeptTask> = {}, q = 1) {
  const n = rows.length + 1
  const branch = `ichor/q${q}-${n}-abcde`
  row(server, id, `[Q${q}][T${n}][${(fields.role ?? "builder").toUpperCase()}] Work`, branch)
  const t: KeptTask = { id, n, quest: "q" + q, title: "Work", brief: "Work", state: "done", tries: 1, after: [],
    run: { server, thread: id, branch, started: 1, ended: 2, model: "test", link: "" }, proved: commit, commit, ...fields }
  save("task", t)
  return t
}
task("away", "returned")
task("beta", "saved")
task("delta", "scout", { role: "scout", summary: "Report", commit: undefined, proved: undefined })
task("husk", "tester", { role: "tester", commit: undefined, summary: "Ready" })
task("beta", "paused", {}, 2)
task("beta", "unproved", { proved: undefined })
task("beta", "retry", { retryRun: true })
task("beta", "parked", { parked: { thread: "parked" } })
task("beta", "back")
task("beta", "dirty")
const ambiguous = task("beta", "ambiguous")
save("task", { ...ambiguous, id: "another-task", quest: "q2" })
task("beta", "wrong-worker")
rows.at(-1)!.server = "delta"
task("beta", "changed")
task("beta", "late-keep")
task("beta", "parent")
row("beta", "child", "Working", "ichor/care-busy").parentThreadId = "parent"
rows.at(-1)!.status = "running"
const active = task("beta", "active")
const lost = task("beta", "lost")
save("quest", { ...quest(1), agents: [{ ...active.run!, ended: undefined, role: "builder", n: active.n, state: "running" }],
  lostTasks: [{ n: lost.n, title: "Lost", brief: "Work", reasons: [], run: lost.run }] })
const race = task("beta", "race")
const pending = (branch: string) => ({ branch, phase: "submit" as const, token: "launch", key: "key",
  title: "Reserved", server: "beta", model: "test", base: "main", had: 0 })
const personal = row("beta", "private", "Private notes", "ichor/q3-personal")
row("beta", "lookalike", "[Q1][T2][BUILDER] Work", "ichor/q1-2-abcde")
row("beta", "fake-care", "[CARE] Private", "ichor/care-private")
const checked: string[] = []
mock.module("../../src/thread-safety.ts", () => ({
  async checkSavedThread(_: Server, project: string, branch: string, path: string, hash?: string) {
    const id = path.slice(1)
    checked.push([project, id, hash].join("/"))
    if (id === "changed") rows.find(t => t.threadId === id)!.status = "running"
    if (id === "late-keep") save("schedule", { ...get("schedule", "threads")!, keep: ["back", id] })
    if (id === "race") save("task", { ...race, workerStart: pending(branch) } as KeptTask)
    if (id === "dirty") return { ok: false, why: "unsaved changes token=fixture123456789" }
    return { ok: true }
  },
}))
const { clearThreads } = await import("../../src/threads.ts")
const calls: string[] = [], probes: string[] = [], sweeps: Record<string, string>[] = []
let personalReads = 0, inspecting = 0, peak = 0
let changeDuringScan = false
let away = true, uncertain = false, silent = false
const ok = (out = "") => ({ ok: true, out, err: "" })
const failed = { ok: false, out: "", err: "unavailable" }
byAgent.run = async (s, script, env) => {
  if (script.includes("thread list")) {
    probes.push(s.id)
    if (s.id === "away" && away) throw Error("token=fixture123456789")
    return ok(JSON.stringify(rows.filter(t => t.server === s.id)))
  }
  if (env.SQL) return ok('@projects [{"id":"t3-p","dir":""}]')
  if (env.MODE) {
    if (s.id === "beta") sweeps.push(env)
    if (env.QNS?.split(",").includes("5")) return ok("@target 5\n@removed ichor/q5-old\t/kept\n@batch 1\n@done")
    return ok(env.MODE === "all" ? "@batch 0\n@done" : "@done")
  }
  const t = rows.find(x => x.threadId === env.ID && x.server === s.id)!
  if (script.includes("thread show")) {
    inspecting++
    peak = Math.max(peak, inspecting)
    await Promise.resolve()
    inspecting--
    if (t === personal) {
      personalReads++
      if (changeDuringScan) t.pinned = true
    }
    if (silent && t.threadId === "cut") return failed
    if (t === personal) save("quest", { ...quest(4), workerStart: pending("ichor/q3-reserved") } as Kept)
    return ok(JSON.stringify({ thread: { ...t, worktreePath: "/" + t.threadId } }))
  }
  if (script.includes("thread settle")) {
    calls.push(t.threadId)
    t.settled = true
    if (uncertain && t.threadId === "cut") { silent = true; return failed }
    return ok()
  }
  throw Error("Unexpected operation")
}
async function pass(id: string, restartAttempt = 0) {
  const r = save("routine", { id, kind: "threads", project: "", at: now, state: "running", slot: now, manual: false, restartAttempt })
  const result = await clearThreads(r, { now })
  return save("routine", { ...get("routine", id)!, ...result, state: silent ? "interrupted" : "done" })
}
const first = await pass("first")
assert.deepEqual(calls, ["saved", "scout", "tester"])
assert(checked.includes("p/saved/" + commit))
assert(checked.includes("p/scout/"))
assert(probes.includes("away") && !probes.includes("mirror"))
assert.match(first.changes!.join(" "), /Could not reach away/)
assert.match(first.changes!.join(" "), /unsaved changes/)
assert.doesNotMatch(JSON.stringify(first), /Private|123456789/)
assert.equal(sweeps.length, 1)
assert.equal(personalReads, 1, "one protection inspection for all five ended quests and care folders")
assert(peak > 1 && peak <= 4)
const ended = sweeps[0]!
assert.equal(ended.MODE, "all")
assert.equal(ended.QNS, "3,5,6,7,8")
assert(ended.UNSETTLED!.includes(personal.branch) && ended.UNSETTLED!.includes("ichor/q3-reserved"))
assert(ended.UNSETTLED!.includes("ichor/care-private"))
assert.equal(get("quest", "q5")!.cleanup!.left.length, 0)
assert.equal(get("quest", "q3")!.cleanup!.left.length, 1, "identical path on a different quest is not proof")
changeDuringScan = true
await pass("changed-list")
assert.equal(sweeps.length, 1, "a pin changed without an updatedAt change during the shared scan")
changeDuringScan = false
console.log("One bounded protection scan covered five quests, a changed list prevented deletion, and only the matching receipt was pruned.")
away = false
await pass("second")
await pass("third")
assert.deepEqual(calls, ["saved", "scout", "tester", "returned"])
console.log("Stale offline workers answered, an unavailable worker returned, and each saved task settled once.")
task("beta", "cut")
task("beta", "later")
uncertain = true
const interrupted = await pass("interrupted")
assert.equal(interrupted.pendingThread?.thread, "cut")
assert.equal(calls.at(-1), "cut")
silent = false
const retry = await pass("retry-pass", 1)
assert.equal(get("routine", "interrupted")?.pendingThread, undefined)
assert.deepEqual(get("routine", "interrupted")?.threads?.map(x => x.thread), ["cut"])
assert.deepEqual(retry.threads?.map(x => x.thread), ["later"])
assert.deepEqual(calls.slice(4), ["cut", "later"])
assert.equal(get("schedule", "threads")?.on, false)
console.log("The interrupted run retained its settlement. Personal, active, pending, paused and recoverable work stayed protected.")

// A store write can yield while a new attempt starts or a thread is protected.
task("beta", "reserved-during-write")
task("beta", "running-during-write")
task("beta", "replaced-intent")
calls.length = 0
const write = spyOn(store, "confirmWrite").mockRejectedValueOnce(new Error("Storage timeout"))
await assert.rejects(pass("timeout"), /Storage timeout/)
write.mockRestore()
assert.deepEqual(calls, [])
assert.equal(get("routine", "timeout")?.pendingThread, undefined)
console.log("An unconfirmed write sent no settlement and left no unsent intent.")

const stop = listen(c => {
  if (c.kind !== "routine" || !("doc" in c) || c.doc.id !== "delayed") return
  const id = c.doc.pendingThread?.thread
  if (id === "reserved-during-write") save("schedule", { ...get("schedule", "threads")!, keep: ["back", "late-keep", id] })
  if (id === "running-during-write") rows.find(t => t.threadId === id)!.status = "running"
  if (id === "replaced-intent") save("routine", { ...c.doc, pendingThread: { server: "beta", thread: "other", title: "" } })
})
await assert.rejects(pass("delayed"), /cleanup changed/)
stop()
assert.deepEqual(calls, [], "Check protections and worker state after the intent write")
assert.equal(get("routine", "delayed")?.pendingThread?.thread, "other")
console.log("Late protection, resumed work and a replaced settlement intent all prevented submission.")

// The worker can return a complete-looking suffix after losing part of its output.
const { runWorktreeCleanup } = await import("../../src/cleanup.ts")
for (const reply of [
  ok("@target 3\n@removed ichor/q3-old\t/kept\n@batch 2\n@done"),
  ok("@target 3\n@removed ichor/q30-old\t/kept\n@batch 1\n@done"),
  ok("@target 3\n@batch 1\n@done"),
  { ...ok("@batch 0\n@done"), lost: true },
]) {
  byAgent.run = async () => reply
  const result = await runWorktreeCleanup(get("server", "beta")!, "p", { mode: "batch", quests: [3], unsettled: [] })
  assert(!result.ok && !result.removed.length && !result.kept.length, JSON.stringify(reply))
}
console.log("Incomplete, lost and cross-quest batch results supplied no removal receipts.")
