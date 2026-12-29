/** An unsent repair preflight can see the failed provider attempt with the same title. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { WorkerStart } from "../../src/engine/worker-start.ts"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-failed-preflight-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { findWorkerStart, titles } = await import("../../src/t3.ts")
  const { attemptKey, recoverWorker } = await import("../../src/engine/worker-start.ts")
  const { lookupReceipt, originOf } = await import("../../src/engine/legacy-start.ts")
  const p = save("project", { id: "fixture", name: "Store", url: "https://example.invalid/test", branch: "main" } as Project)
  const s = save("server", { id: "delta", ssh: "worker.invalid", on: true })
  const thread = "mcp:previous", runId = "run:thread:mcp%3Aprevious:ordinal:1"
  const model = "codex/test", branch = "ichor/q106-16-3b8r9", next = "ichor/q106-16-3v0rv"
  const run = { thread, server: s.id, branch, model, started: 1798539915814, ended: 1798540044276, link: "" }
  const agent = { ...run, n: 16, state: "done", role: "repair" } as const
  const q: Kept = { id: "q", project: p.id, title: "Retry", goal: "Fix", at: 1, starts: 6, round: 9,
    n: 106, state: "working", threads: [thread], agents: [agent] }
  const task: KeptTask = { id: "t", n: 16, quest: q.id, role: "repair", state: "waiting", tries: 1, brief: "Fix",
    title: "Repair failing proof", after: [], run, parked: { thread, branch },
    providerRecovery: { phase: "waiting", why: "", attempts: 0, saved: "a".repeat(40),
      thread, server: s.id, branch, started: run.started, token: "b".repeat(24), runId } }
  const title = titles.party(q, task)
  const intent: WorkerStart = { title, branch: next, model, phase: "lookup", server: s.id, token: "a".repeat(24),
    base: "origin/" + next + "-parked", key: attemptKey(q, task), origin: originOf(s, p), had: 2 }
  intent.lookupReceipt = lookupReceipt(intent)
  const row = { title, threadId: thread, projectId: "checkout", latestRunId: runId, settled: false, status: "failed",
    waitingForInput: false, blockedOnThreadWait: false, pendingBackgroundTasks: [], updatedAt: "2026-12-29T10:27:17.989Z" }
  const shown = { ...row, pendingRequestCount: 0, activeRunId: null, runCount: 1, branch }
  const reply = { thread: shown, messages: [{ role: "user", text: "Apply the fix", runId }], error: "Failed to execute statement" }
  let list: unknown[] = [row], detail: unknown = reply
  const unexpected: string[] = []
  byAgent.run = async (_, script, env) => {
    const ok = (value: unknown) => ({ ok: true, out: JSON.stringify(value), err: "" })
    if (script.includes("thread list")) return ok(list)
    if (script.includes("thread show")) {
      if (env.ID === "other") return ok({ thread: { ...shown, threadId: "other", branch: next, status: "completed" } })
      return ok(env.N === "1" ? detail : { ...reply, messages: [] })
    }
    unexpected.push("unexpected worker operation")
    throw Error("Only read-only lookup is allowed")
  }
  function reset(t: KeptTask = task, record = intent) {
    save("quest", q)
    save("task", { ...t, workerStart: record } as KeptTask)
    list = [row]
    detail = reply
  }
  const probe = (x = intent) => findWorkerStart(s, p, x)
  reset()
  assert.equal(await probe(), null, "The saved failed writer cannot own the replacement branch")
  let protectedCases = 0
  const kept = async (x = intent) => {
    assert.equal(await probe(x), undefined)
    protectedCases++
    reset()
  }
  for (const change of [{ activeRunId: runId }, { status: "running" }, { waitingForInput: true }, { settled: true },
    { readOnly: true }, { runCount: 2 }, { latestRunId: "other" }, { branch: next }, { pendingRequestCount: 1 },
    { pendingBackgroundTasks: [{}] }, { pendingMessageCount: 1 }, { queuedMessages: [{}] }, { pendingApprovalCount: 1 },
    { updatedAt: "2026-12-29T10:27:26.000Z" }, { projectId: "other" }, { parentThreadId: "parent" }]) {
    detail = { ...reply, thread: { ...shown, ...change } }
    await kept()
  }
  for (const change of [{ status: "running" }, { pendingBackgroundTasks: [1] }, { latestRunId: "another" },
    { readOnly: true }, { waitingForInput: true }, { activeRunId: "running" }]) {
    list = [{ ...row, ...change }]
    await kept()
  }
  for (const change of [{ messages: [] }, { error: { runId: "other" } }, { latestRun: { runId, status: "running" } }]) {
    detail = { ...reply, ...change }
    await kept()
  }
  for (const change of [{ saved: undefined }, { saved: "0".repeat(40) }, { started: 1 }, { runId: "other" },
    { branch: "other" }, { server: "other" }, { stop: "denied" as const }, { phase: "blocked" as const }]) {
    reset({ ...task, providerRecovery: { ...task.providerRecovery!, ...change } })
    await kept()
  }
  for (const changed of [{ agents: [agent, agent] }, { threads: [] }, { state: "paused" as const }, { resuming: true }]) {
    save("quest", { ...q, ...changed })
    await kept()
  }
  for (const changed of [{ ...intent, phase: "submit" as const }, { ...intent, token: "another" },
    { ...intent, lookupReceipt: undefined }]) {
    reset(task, changed)
    await kept(changed)
  }
  list = [row, { ...row, threadId: "other", status: "completed" }]
  await kept()
  const waiting = get("task", task.id) as KeptTask
  await recoverWorker(p, q, waiting.workerStart!, waiting)
  const after = get("task", task.id) as KeptTask
  assert.equal(after.workerStart, undefined)
  assert.equal(after.workerRepairs?.count, 1)
  assert.equal(after.tries, 1)
  assert.deepEqual(after.providerRecovery, task.providerRecovery)
  assert.deepEqual(after.parked, task.parked)
  assert.deepEqual(after.run, task.run)
  assert.deepEqual(unexpected, [])
  console.log("One empty preflight released, source and saved revision retained, no launch or stop.", protectedCases, "unsafe lookups held.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
