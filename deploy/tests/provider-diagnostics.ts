import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "provider-audit-"))
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const { save, listen } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { attemptKey } = await import("../../src/engine/worker-start.ts")
const { workerOwnership } = await import("../worker-ownership.ts")
const project: Project = { id: "demo", name: "Demo", url: "demo.invalid", branch: "main", rule: "any",
  servers: [], push: "ask", models: { god: "", leader: "", judge: "", party: "", helper: "" } }
const secret = "private-fixture-content"
const cases = [
  [30, 4, 3, 1799992], [50, 5, 2, 1799995], [44, 6, 4, 1800000], [45, 8, null, null],
] as const
const at = 1800000000000
save("project", project)
save("server", { id: "worker", ssh: "worker.invalid", on: true })
save("server", { id: "offline", ssh: "offline.invalid", on: false })
const rows = cases.map(([n, task, repeats, delay]) => {
  const q: Kept = { id: "quest" + n, project: project.id, n, state: "working", round: 1, at: 1,
    title: secret, goal: secret }
  const threadId = "thread" + n, branch = "ichor/q" + n + "-" + task + "-abc"
  const title = `[Q${n}][T${task}][BUILDER] ${secret}`
  const run = { server: "worker", thread: threadId, model: "fixture/model", link: "", branch, started: 10 }
  const t: KeptTask = { id: "task" + n, quest: q.id, n: task, title, brief: secret, after: [], role: "builder",
    state: "running", tries: 1, run }
  if (n === 44) {
    t.state = "waiting"
    t.run = undefined
    t.tries = 0
    t.workerStart = { server: run.server, model: run.model, branch, title, base: "main", had: 0,
      token: secret, key: attemptKey(q, t), phase: "submit" }
  }
  save("quest", q)
  save("task", t)
  const queued = n === 44 || n === 45
  const runCount = queued ? 2 : 1
  const thread = { threadId, title, branch, projectId: "project", status: "running", settled: false,
    worktreePath: "/work/" + secret, createdAt: "2026-01-01", updatedAt: "2026-01-02", runCount,
    activeRunId: threadId + ":ordinal:1", pendingRequestCount: n === 45 ? 1 : 0,
    pendingQuestionRequestIds: n === 45 ? [secret] : [], pendingApprovalRequestIds: [], pendingRequests: [] }
  const messages = [{ runId: threadId + ":ordinal:" + runCount, role: queued ? "user" : "assistant", text: secret }]
  const signal = delay && { kind: "stalled", runCount, repeats, at, retryAt: at + delay, reason: secret, raw: secret }
  return { thread, messages, signal }
})

let mutations = 0, calls = 0, resumed = false
const reply = (out: string) => ({ ok: true, out, err: "" })
byAgent.run = async (server, script, env) => {
  calls++
  if (server.id === "worker") {
    if (script.includes("thread list --project")) return reply(JSON.stringify(rows.map(r => r.thread)))
    const row = rows.find(r => r.thread.threadId === env.ID)
    if (row && script.includes("thread show")) {
      const payload = JSON.stringify({ thread: row.thread, messages: row.messages, error: null })
      const signal = resumed && !row.signal ? { kind: "progress", at, runCount: 2 } : row.signal
      return reply(payload + (env.PROVIDER_SIGNAL && signal ? "\nICHOR_PROVIDER=" + JSON.stringify(signal) : ""))
    }
    // With no flags this reads the saved selection for pending launch matching.
    if (row && script.trim().endsWith('thread configure "$ID" --json'))
      return reply(JSON.stringify({ instanceId: "fixture", model: "model" }))
    if (script.includes("@writer") && env.SAVE === "") return reply("@writer " + "a".repeat(64) + " clean none")
  }
  mutations++
  return { ok: false, out: "", err: secret }
}
const lines: string[] = [], errors: string[] = []
const output = { log: (line: string) => { lines.push(line) }, error: (...args: unknown[]) => { errors.push(args.join(" ")) } }
const inspect = (...args: string[]) => workerOwnership(args, async () => {}, output)
const stop = listen(() => { mutations++ })
try {
  assert.equal(await inspect("30:4", "50:5", "44:6", "45:8"), 1)
  assert.deepEqual(errors, [])
  assert.equal(lines.length, cases.length)
  for (const [i, [q, t, repeats, delay]] of cases.entries()) {
    const report = JSON.parse(lines[i]!)
    assert.equal(report.pair, q + ":" + t)
    assert.equal(report.pendingLaunch, q === 44)
    assert.equal(report.activeWriters, 1)
    const attempt = report.evidence.find((e: { thread: string }) => e.thread === "thread" + q)
    assert.equal(attempt.queuedWork, q === 44 || q === 45)
    assert.equal(attempt.pendingRequests, q === 45 ? 1 : 0)
    assert.deepEqual(attempt.provider, delay ? { kind: "stalled", repeats, at, retryAt: at + delay, delayMs: delay } : null)
    if (q === 44 || q === 45) {
      assert.equal(report.state, "blocked")
      assert.ok(report.why)
    }
  }
  // A later active projection may be readable while the follow-up is still queued.
  resumed = true
  assert.equal(await inspect("45:8"), 1)
  const pending = JSON.parse(lines.at(-1)!).evidence[0]
  assert.equal(pending.provider.kind, "progress")
  assert.equal(pending.queuedWork, true)
  stop()
  save("quest", { id: "other", n: 30, project: "elsewhere", title: secret, goal: secret, state: "working", round: 1, at: 1 })
  listen(() => { mutations++ })
  const before = calls
  assert.equal(await inspect("30:4"), 1)
  assert.match(errors.join(" "), /ambiguous/)
  assert.equal(calls, before)
  assert.equal(await inspect("--project", project.id, "30:4"), 0)
  assert.equal(JSON.parse(lines.at(-1)!).state, "owned")
  assert.ok(![...lines, ...errors].join("").includes(secret))
  assert.equal(mutations, 0)
  console.log("30:4 50:5 44:6 45:8 inspected with pending and queued work protected, redacted output and zero mutations.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
