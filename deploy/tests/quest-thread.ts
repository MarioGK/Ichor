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
let duringShow = () => {}
let detail: Partial<Row> = {}
let listCalls = 0, showCalls = 0, settleCalls = 0, gitProbes = 0
let showHook: ((id: string) => Promise<void> | void) | undefined
let settleHook: ((id: string) => { ok: boolean; out: string; err: string } | undefined) | undefined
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
  if (env.FAST_INVENTORY) return { ok: false, out: "", err: "unavailable" }
  if (script.includes("thread list")) { listCalls++; return ok(JSON.stringify(rows)) }
  if (script.includes("echo @saved") || script.includes("ls-remote") || script.includes("worktree list")) {
    gitProbes++
    unexpected.push(script)
    throw Error("Open-quest settlement must not run Git probes")
  }
  const t = rows.find(r => r.threadId === env.ID)!
  if (script.includes("thread show")) {
    showCalls++
    duringShow()
    if (showHook) await showHook(t.threadId)
    if (!t) return { ok: false, out: "", err: "Thread not found" }
    return ok(JSON.stringify({ thread: { ...t, ...detail, runCount: 1 }, messages: [] }))
  }
  for (const action of ["settle", "unsettle", "send"]) if (script.includes("thread " + action)) {
    if (action === "settle") {
      settleCalls++
      const override = settleHook?.(t.threadId)
      if (override) return override
    }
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
assert.deepEqual([gitProbes, listCalls, showCalls, settleCalls], [0, 1, 1, 1],
  "Happy path must use 0 Git probes, 1 shared list, 1 show, and 1 settle")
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
for (const state of ["paused", "stuck", "planning"] as const) {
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
duringShow = () => { save("task", { ...t, commit: "b".repeat(40), proved: "b".repeat(40) } as KeptTask) }
await pass()
save("task", t)
duringShow = () => { item.branch += "-changed" }
await pass()
item.branch = t.run!.branch!
duringShow = () => {}
assert.equal(calls.length, 4)
await pass()
assert.equal(calls.at(-1), "settle t5")
console.log("Changed evidence, pending work, descendants and controls protected until clear.")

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

// Sibling threads on the same host share 1 inventory and settle concurrently.
const sib1 = task(7), sib2 = task(8)
listCalls = 0
let inFlight = 0, peak = 0
const bothIn = Promise.withResolvers<void>()
showHook = async id => {
  if (id !== sib1.item.threadId && id !== sib2.item.threadId) return
  inFlight++
  peak = Math.max(peak, inFlight)
  if (peak === 2) bothIn.resolve()
  await Promise.race([bothIn.promise, Bun.sleep(500)])
  inFlight--
}
await pass()
showHook = undefined
assert.equal(listCalls, 1, "Siblings must share one preliminary inventory")
assert.equal(peak, 2, "Sibling threads on the same host must settle concurrently")
assert(sib1.item.settled && sib2.item.settled)

// Missing thread (gone: true from t3.settle) still verifies via ask() and stores no fake receipt.
const missing = task(9)
showCalls = 0
settleHook = id => {
  if (id !== missing.item.threadId) return
  const idx = rows.indexOf(missing.item)
  if (idx >= 0) rows.splice(idx, 1)
  return { ok: false, out: "", err: "Thread not found" }
}
await pass()
settleHook = undefined
assert.equal(showCalls, 2, "Missing thread must run post-settle ask() verification")
assert(!all("routine").some(r => r.threads?.some(x => x.thread === missing.item.threadId)),
  "Missing thread must not record a fake restorable receipt")
assert.equal(gitProbes, 0)
assert.deepEqual(unexpected, [])
console.log("The same thread reopened before repair. Take back held across another pass. Siblings ran concurrently. Missing thread left no fake receipt. No Git probes, folder or branch cleanup.")

// Multi-repo workspace: task running in an additional repository settles via its repo checkout inventory.
{
  const mp = save("project", {
    id: "mp", name: "Multi", url: "https://example.invalid/org/main.git", branch: "main",
    repos: [{ id: "orch", name: "Orch", url: "https://example.invalid/org/orch.git", branch: "main" }],
    rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  })
  const mq = save("quest", {
    id: "mq", n: 1, project: mp.id, title: "Multi", goal: "Ship", state: "working", at: now, round: 1,
    threads: ["mt1"],
  } as Kept) as Kept
  const mBranch = "ichor/q1-1-orch1"
  const mRow: Row = {
    threadId: "mt1", title: "[Q1][T1][BUILDER] Multi", branch: mBranch, projectId: "workspace-orch",
    status: "completed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null,
  }
  rows.push(mRow)
  save("task", {
    id: "mq-1", n: 1, quest: mq.id, title: "Multi", brief: "Multi", state: "done", tries: 1, after: [],
    repo: "orch", run: { ...run("mt1", mBranch), repo: "orch" }, proved: commit, commit,
  } as KeptTask)
  const listedIds: string[] = []
  const origRun = byAgent.run
  byAgent.run = async (s, script, env, stdin, ms, recheck) => {
    if (script.includes("thread list")) {
      listedIds.push(env.ID ?? "")
      const match = env.ID === "mp--orch" ? [mRow] : []
      return ok(JSON.stringify(match))
    }
    return origRun(s, script, env, stdin, ms, recheck)
  }
  await settleFinishedQuestThreads(mq.id)
  byAgent.run = origRun
  assert(listedIds.includes("mp--orch"), `expected secondary repo inventory mp--orch, got ${JSON.stringify(listedIds)}`)
  assert.equal(mRow.settled, true, "secondary repo task thread must settle promptly")
  console.log("Multi-repo secondary checkout thread settled promptly via mp--orch inventory.")
}
