/** A real store and T3 command path with a private worker and controllable observations. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/quests.ts"
import type { Listed } from "../../src/t3.ts"
import type { Run } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-quest-thread-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, HOME: home, ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
const { save, get, all } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { sending } = await import("../../src/thread-sending.ts")
const now = Date.now() - 1000, stamp = new Date(now).toISOString()
const commit = "a".repeat(40)
const p = save("project", {
  id: "p", name: "Work", url: "", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})
const schedule = save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 30 }, from: now })
save("server", { id: "husk", on: true, ssh: "husk.invalid" })
const run = (thread: string, branch: string): Run => ({
  server: "husk", thread, branch, started: now - 100, ended: now, model: "test", link: "",
})
const q: Kept = { id: "q", n: 1, project: p.id, title: "Work", goal: "Finish", state: "judging", at: now, round: 1,
  judge: { ...run("angel", "ichor/q1-judge-flash-1"), ended: undefined }, leader: run("leader", "ichor/q1-plan-1") }
type Row = Listed & { branch: string; activeRunId?: string | null; queuedMessageCount?: number }
const rows: Row[] = []
function row(threadId: string, title: string, branch: string) {
  const item: Row = { threadId, title, branch, projectId: "workspace", status: "completed", link: "",
    createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null }
  rows.push(item)
  return item
}
function task(n: number, fields: Partial<KeptTask> = {}) {
  const id = "t" + n, branch = `ichor/q1-${n}-abcde`
  const item = row(id, `[Q1][T${n}][${(fields.role ?? "builder").toUpperCase()}] Work`, branch)
  const t: KeptTask = { id, n, quest: q.id, title: "Work", brief: "Work", state: "done", tries: 1, after: [],
    run: run(id, branch), proved: commit, commit, ...fields }
  save("task", t)
  return { item, t }
}

save("quest", q)
row("angel", "[Q1][ANGEL R1] Work", q.judge!.branch!).status = "running"
row("leader", "[Q1][LEADER] Work", q.leader!.branch!)
row("personal", "[Q1][T1][BUILDER] Work", "my-work")
const loaded = task(1)
const calls: string[] = [], unexpected: string[] = []
let duringGit = () => {}
let dirty = false
let detail: Partial<Row> = {}
const ok = (out = "") => ({ ok: true, out, err: "" })
// The previous engine only recognized saved tasks while the quest was working.
const { collectStoreThreads, liveSnapshot, takeBackThreads } = await import("../../src/threads.ts")
const docs = { projects: [p], quests: [q], tasks: [loaded.t], routines: [] }
const immediate = collectStoreThreads(docs, { questId: q.id })
assert.equal(immediate.completions.get(loaded.item.threadId)?.task, loaded.t.id,
  "A saved builder must remain eligible for prompt settlement during Angel review")

// Load the modules before installing the test transport. Agent initialization
// registers the production transport as an import side effect.
const { settleFinishedQuestThreads } = await import("../../src/quest-thread.ts")
const { tellRun } = await import("../../src/engine/threads.ts")
byAgent.run = async (_, script, env) => {
  if (script.includes("thread list")) return ok(JSON.stringify(rows))
  if (script.includes("echo @saved")) {
    duringGit()
    return dirty ? { ok: false, out: "", err: "unsaved" } : ok("@saved")
  }
  const t = rows.find(r => r.threadId === env.ID)!
  if (script.includes("thread show")) return ok(JSON.stringify({ thread: { ...t, ...detail, runCount: 1 }, messages: [] }))
  for (const action of ["settle", "unsettle", "send"]) if (script.includes("thread " + action)) {
    calls.push(action + " " + t.threadId)
    if (action === "send") assert.equal(t.settled, false)
    else t.settled = action === "settle"
    return ok()
  }
  unexpected.push(script)
  throw Error("No checkout removal, branch changes or launches allowed")
}

// All documents exist before the lifecycle module is loaded. No task write wakes it.
const pass = () => settleFinishedQuestThreads(q.id)
assert.equal(liveSnapshot().completions.has("t1"), false)
await pass()
assert.deepEqual(calls, ["settle t1"])
assert.equal(get("task", "t1"), loaded.t)
save("quest", { ...q, state: "working" })
const second = task(2)
await Promise.all([pass(), pass()])
assert.deepEqual(calls, ["settle t1", "settle t2"])
task(3, { role: "scout", proved: undefined, commit: undefined, summary: "Findings" })
task(4, { role: "tester", proved: undefined, commit: undefined, result: "Verified" })
save("quest", q)
await pass()
assert.deepEqual(calls.slice(2), ["settle t3", "settle t4"])
console.log("Loaded review, concurrent working passes, rapid review, scout and tester settled once with an active Angel.")

const { t, item } = task(5)
const reserved = { server: "husk", model: "test", key: "k", token: "token", title: item.title, branch: item.branch, base: "main", had: 0 }
for (const fields of [
  { state: "running" }, { proved: undefined }, { run: { ...t.run!, ended: undefined } },
  { retryRun: true }, { retryProof: true }, { retryMerge: { files: [], questBranch: "main" } },
  { proofTarget: commit }, { shots: [{ file: "x", what: "y" }] }, { workerStart: reserved },
  { check: { ...run("check", "ichor/q1-check-1"), ended: undefined } },
  { parked: { thread: t.id, why: "recover" } }, { run: { ...t.run!, toolAsking: true } },
  { run: { ...t.run!, asked: { state: "sending" } } }, { role: "repair" },
] satisfies Partial<KeptTask>[]) {
  save("task", { ...t, ...fields } as KeptTask)
  await pass()
}
save("task", t)
for (const state of ["paused", "stuck", "planning", "asking"] as const) {
  save("quest", { ...q, state })
  await pass()
}
save("quest", { ...q, questions: [{ id: "ask", n: 1, who: "task", task: 5, thread: t.id, server: "husk",
  at: now, parts: [], about: "other", kind: "asked", secret: false, state: "open" }] })
await pass()
save("quest", q)
save("project", { ...p, archived: now })
await pass()
save("project", p)
save("schedule", { ...schedule, on: false })
await pass()
save("schedule", schedule)
sending.set(t.id, Promise.resolve())
await pass()
sending.delete(t.id)
for (detail of [{ status: "running" }, { projectId: "other" }, { activeRunId: "live" }, { queuedMessageCount: 1 },
  { pinned: true }, { waitingForInput: true }, { pendingBackgroundTasks: 1 }, { title: "Private" }]) await pass()
detail = {}
const child = row("child", "Child", "")
child.parentThreadId = t.id
child.settled = true
const grandchild = row("grandchild", "Grandchild", "")
grandchild.parentThreadId = child.threadId
grandchild.status = "running"
await pass()
grandchild.status = "completed"
grandchild.settled = true
dirty = true
await pass()
dirty = false
duringGit = () => { save("task", { ...t, commit: "b".repeat(40), proved: "b".repeat(40) } as KeptTask) }
await pass()
save("task", t)
duringGit = () => { item.branch += "-changed" }
await pass()
item.branch = t.run!.branch!
duringGit = () => {}
assert.equal(calls.length, 4)
await pass()
assert.equal(calls.at(-1), "settle t5")
console.log("Changed evidence, pending work, descendants, controls and unsaved work protected until clear.")

save("quest", { ...q, state: "working" })
const repair: KeptTask = { ...second.t, id: "repair", n: 6, role: "repair", state: "waiting", together: true, retryRun: true }
save("task", repair)
let resumed: Run | undefined
await assert.rejects(tellRun(repair.run!, () => "Stale", () => assert.fail("stale send"), { guard: () => false }))
assert.equal(second.item.settled, true)
await tellRun(repair.run!, () => "Repair", r => { resumed = r }, { guard: () => get("task", repair.id) === repair })
assert.equal(resumed?.thread, "t2")
assert.deepEqual(calls.slice(-2), ["unsettle t2", "send t2"])
await pass()
assert.equal(second.item.settled, false)
const history = all("routine").find(r => r.threads?.some(x => x.thread === t.id))!
await takeBackThreads(history)
assert(get("schedule", "threads")?.keep?.includes(t.id))
await pass()
assert.equal(item.settled, false)
const old = run("prior", "ichor/q1-judge-flash-2")
row(old.thread, "[Q1][ANGEL R1] Earlier", old.branch!)
const priorReview: Kept = { ...q, state: "push?", threads: [old.thread], agents: [
  { ...old, role: "judge", state: "done", round: 1 },
  { ...q.leader!, role: "leader", state: "done" },
  { ...q.judge!, role: "judge", state: "running", round: 2 },
] }
save("quest", priorReview)
await pass()
assert.equal(calls.at(-1), "settle prior")
assert(!calls.some(x => / (angel|leader|personal)$/.test(x)))
const passed = run("passed", "ichor/q1-judge-flash-3")
row(passed.thread, "[Q1][ANGEL R1] Passed", passed.branch!)
const reviewed: Kept = { ...q, judge: passed, threads: [passed.thread], commit, passed: commit,
  agents: [{ ...passed, role: "judge", state: "done", round: 1 }] }
save("quest", reviewed)
await pass()
assert.equal(calls.at(-1), "settle prior")
save("quest", { ...reviewed, state: "push?" })
await pass()
assert.equal(calls.at(-1), "settle passed")
assert.deepEqual(unexpected, [])
console.log("The same thread reopened before repair. Take back held across another pass. No folder or branch cleanup.")
