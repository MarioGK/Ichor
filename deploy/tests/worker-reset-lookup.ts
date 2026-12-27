/** A different wish reused Q49 T11's title after the earlier quest was settled. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-reset-lookup-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { findWorkerStart } = await import("../../src/t3.ts")
  const { attemptKey, recoverWorker } = await import("../../src/engine/worker-start.ts")
  const { lookupReceipt, originOf } = await import("../../src/engine/legacy-start.ts")
  const p = save("project", { id: "p", name: "Reset", url: "https://example.invalid/git", branch: "main" } as Project)
  const s = save("server", { id: "delta", ssh: "delta.invalid", on: true })
  const q: Kept = { id: "q", project: p.id, n: 49, title: "Q", goal: "Work", round: 1, starts: 5, state: "working",
    at: Date.parse("2026-12-26T23:11:00Z"), wished: Date.parse("2026-12-26T23:09:57Z"), threads: ["other"] }
  save("quest", q)
  const task: KeptTask = { id: "q-11", quest: q.id, n: 11, state: "waiting", role: "repair", title: "Merge", brief: "Join", after: [], tries: 0 }
  const x = { title: "[Q49][T11][REPAIR] Merge", branch: "ichor/q49-11-1zpzi", model: "codex/test", questId: q.id }
  const row = { threadId: "old", projectId: "checkout", title: x.title, status: "completed", settled: true,
    createdAt: "2026-12-25T23:03:34.699Z", updatedAt: "2026-12-26T02:20:47.126Z", settledAt: "2026-12-26T02:20:47.126Z",
    latestRunId: "run:thread:old:ordinal:1", blockedOnThreadWait: false, waitingForInput: false, pendingBackgroundTasks: [] }
  const detail = { ...row, branch: "ichor/q49-11-36gpu", activeRunId: null, pendingRequestCount: 0, runCount: 1 }
  let listed = {}, shown = {}, last = row.latestRunId
  const unexpected: string[] = []
  byAgent.run = async (_, script, env) => {
    const ok = (v: unknown) => ({ ok: true, out: JSON.stringify(v), err: "" })
    if (script.includes("thread list")) return ok([{ ...row, ...listed }])
    if (script.includes("thread show")) return ok({ thread: { ...detail, ...shown }, messages: env.N === "1" ? [{ runId: last }] : [] })
    unexpected.push(script)
    throw Error("Unexpected worker command")
  }
  const probe = () => findWorkerStart(s, p, x)
  assert.equal(await probe(), null, "A settled thread predating this wish blocked a different branch")
  for (shown of [{ status: "running" }, { settled: false }, { activeRunId: "live" }, { pendingRequestCount: 1 },
    { branch: x.branch }, { branch: "ichor/q49-12-36gpu" }, { updatedAt: row.createdAt }, { queuedMessageCount: 1 }, { runCount: 2 }])
    assert.equal(await probe(), undefined, JSON.stringify(shown))
  for (listed of [{ updatedAt: "2026-12-26T23:10:00Z" }, { settledAt: undefined }, { waitingForInput: true },
    { pinned: true }, { pendingBackgroundTasks: ["pending"] }]) {
    shown = listed
    assert.equal(await probe(), undefined, JSON.stringify(listed))
  }
  shown = listed = {}
  last = "wrong"
  assert.equal(await probe(), undefined)
  last = row.latestRunId
  save("quest", { ...q, threads: ["old"] } as Kept)
  assert.equal(await probe(), undefined)
  save("quest", q)
  const { questId: _, ...data } = x
  for (const phase of ["submit", "lookup"] as const) {
    const record = { ...data, phase, key: attemptKey(q, task), token: "intent", server: s.id, origin: originOf(s, p), base: "origin/ichor/q49", had: 0 }
    const workerStart = { ...record, lookupReceipt: phase === "lookup" ? lookupReceipt(record) : undefined }
    const t = save("task", { ...task, workerStart } as KeptTask)
    await recoverWorker(p, q, workerStart, t)
    assert.equal((get("task", t.id) as KeptTask).workerStart?.phase, phase === "submit" ? "submit" : undefined)
  }
  const { wanted } = await import("../../src/agent37.ts")
  const rental = { instance: "original", project: p.id, state: "asleep" as const, made: 1 }
  const sleeping = save("server", { ...s, on: false, rented: rental, agent: { joined: 1, connected: false } })
  const workerStart = { ...data, phase: "lookup" as const, key: attemptKey(q, task), token: "rental", server: s.id,
    origin: originOf(sleeping, p), base: "origin/ichor/q49", had: 0 }
  const pending = save("task", { ...task, workerStart } as KeptTask)
  await recoverWorker(p, q, workerStart, pending)
  assert.equal(wanted.has(rental.instance), false, "A passive launch check requested a paid wake")
  assert.equal((get("task", task.id) as KeptTask).workerStart, workerStart)
  save("server", { ...sleeping, rented: { ...rental, state: "awake", drain: true }, agent: { joined: 1, connected: true },
    load: { at: Date.now(), online: true, cores: 4, load1: 1, freeGb: 3, totalGb: 8, diskGb: 30 } })
  await recoverWorker(p, q, workerStart, pending)
  assert.equal((get("task", task.id) as KeptTask).workerStart, undefined, "An awake draining worker could not confirm the lookup")
  assert.deepEqual(unexpected, [])
  console.log("Q49 T11 returned to the queue after a verified pre-wish collision. Ambiguous evidence and submitted launches stayed protected.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
