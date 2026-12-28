/** Exercise the real strict CLI and receipt path without sleeping for worker latency. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { KeptTask } from "../../src/quests.ts"
import type { Listed } from "../../src/t3.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-slow-list-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
const { save, all } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { settleFinishedQuestThreads: pass } = await import("../../src/quest-thread.ts")
const now = Date.now() - 1000, stamp = new Date(now).toISOString()
save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 30 }, from: now })
for (const id of ["husk", "fast"]) save("server", { id, on: true, ssh: id + ".invalid" })
for (const id of ["p", "other"]) save("project", { id, name: id, url: "", branch: "main",
  rule: "any", servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })

type Row = Listed & { branch: string; activeRunId?: string }
const rows = new Map<string, Row>()
function member(n: number, server = "husk", project = "p") {
  const quest = "q" + n, thread = "t" + n, branch = `ichor/q${n}-1-abcde`, commit = "a".repeat(40)
  save("quest", { id: quest, n, project, title: "Work", goal: "Finish", state: "working", at: now, round: 1 })
  const task: KeptTask = { id: thread, n: 1, quest, title: "Work", brief: "Work", state: "done",
    tries: 1, after: [], commit, proved: commit,
    run: { thread, server, branch, model: "test", link: "", started: now - 100, ended: now } }
  save("task", task)
  rows.set(thread, { threadId: thread, projectId: server + project, title: `[Q${n}][T1][BUILDER] Work`,
    branch, link: "", status: "completed", createdAt: stamp, updatedAt: stamp, settled: false })
  return quest
}
const receipts = () => all("routine").flatMap(r => r.threads?.map(t => t.thread) ?? []).sort()
const ok = (out = "") => ({ ok: true, out, err: "" })
const calls: string[] = [], budgets: number[] = [], settled: string[] = []
const durations = [12_198, 15_778, 7_248]
let fault = "", afterGit = false
let hold: Promise<void> | undefined
let busy = 0, peak = 0
byAgent.run = async (server, script, env, _, ms) => {
  if (script.includes("thread list")) {
    const workspace = server.id + env.ID
    calls.push(workspace)
    budgets.push(ms)
    if (server.id === "husk") {
      peak = Math.max(peak, ++busy)
      try { await hold } finally { busy-- }
      if (ms < (durations.shift() ?? 12_198) || (afterGit && fault === "timeout"))
        return { ok: false, out: "", err: "timed out" }
    }
    const items = [...rows.values()].filter(r => r.projectId === workspace)
    if (afterGit && fault === "child") items.push({ ...rows.get("t5")!, threadId: "child",
      parentThreadId: "t5", branch: "", status: "running" })
    while (items.length < 1330) items.push({ ...items[0]!, threadId: "old" + items.length,
      branch: "", title: "Archived", settled: true })
    const out = JSON.stringify(items)
    if (afterGit && fault === "partial") return ok(out.slice(0, -1))
    return { ...ok(out), lost: afterGit && fault === "lost" }
  }
  if (script.includes("echo @saved")) {
    calls.push("git")
    afterGit = true
    return ok("@saved")
  }
  const item = rows.get(env.ID!)!
  if (script.includes("thread show")) {
    calls.push("show " + env.ID)
    const activeRunId = afterGit && fault === "active" ? "live" : null
    return ok(JSON.stringify({ thread: { ...item, runCount: 1, activeRunId }, messages: [] }))
  }
  if (script.includes("thread settle")) {
    settled.push(item.threadId)
    item.settled = true
    return ok()
  }
  throw Error("unexpected command")
}

await pass(member(1))
assert.deepEqual(receipts(), ["t1"], "A 1330-row worker taking 12198 and 15778 ms must settle once")
assert.deepEqual(calls, ["huskp", "show t1", "git", "huskp", "show t1", "show t1"])
assert.deepEqual(budgets, [30_000, 30_000])
console.log("1330 rows, 12198 and 15778 ms within both transport budgets, one confirmed receipt")

calls.length = 0
await Promise.all([pass(member(2)), pass(member(3)), pass(member(4, "husk", "other"))])
assert.equal(calls.filter(c => c === "huskp").length, 3, "one shared initial and two independent fresh lists")
assert.equal(calls.filter(c => c === "huskother").length, 2)
assert.equal(peak, 1)
assert.deepEqual(receipts(), ["t1", "t2", "t3", "t4"])

const retry = member(5)
for (fault of ["active", "child", "timeout", "lost", "partial"]) {
  afterGit = false
  calls.length = 0
  await pass(retry)
  assert.deepEqual(calls.slice(0, 4), ["huskp", "show t5", "git", "huskp"], fault)
  assert(!settled.includes("t5"), fault)
  assert(!receipts().includes("t5"), fault)
}
fault = ""
await pass(retry)
assert.equal(receipts().filter(id => id === "t5").length, 1)
console.log("Shared preliminary list, isolated projects, fresh activity, descendants and uncertain replies protected")

// Fire just the list deadline while the transport is still outstanding.
calls.length = 0
const hung = member(6), fast = member(7, "fast")
const gate = Promise.withResolvers<void>()
hold = gate.promise
const original = globalThis.setTimeout
let expire: (() => void) | undefined
globalThis.setTimeout = new Proxy(original, {
  apply(target, receiver, args) {
    if (args[1] === 30_000) expire = args[0]
    return Reflect.apply(target, receiver, args)
  },
})
try {
  const pending = pass(hung)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(busy, 1)
  assert(expire, "caller must bound even a transport that never returns")
  const timeout = expire
  await pass(fast)
  assert(receipts().includes("t7"))
  timeout()
  await pending
  assert(!receipts().includes("t6"))
} finally {
  globalThis.setTimeout = original
  hold = undefined
  gate.resolve()
}
await new Promise<void>(resolve => setImmediate(resolve))
assert.equal(calls.filter(c => c === "git").length, 1, "only the fast host may reach Git")
assert(!settled.includes("t6"))
await pass(hung)
assert.deepEqual(settled.sort(), ["t1", "t2", "t3", "t4", "t5", "t6", "t7"])
assert.deepEqual(receipts(), settled)
assert(budgets.every(ms => ms === 30_000))
console.log("Fast host progressed during a hang, late output ignored, next pass recovered once")
