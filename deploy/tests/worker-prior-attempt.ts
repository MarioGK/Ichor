/** Q43 and Q51 had a completed same-title thread from a different branch. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-prior-attempt-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { findWorkerStart } = await import("../../src/t3.ts")
  const { attemptKey, recoverWorker } = await import("../../src/engine/worker-start.ts")
  const p = save("project", { id: "p", name: "Retry", url: "https://example.invalid/test", branch: "main" } as Project)
  const s = save("server", { id: "one", ssh: "one.invalid", on: true })
  const q: Kept = { id: "q", n: 43, title: "Plan", goal: "Work", state: "planning", project: p.id, round: 1, starts: 1, at: 1, threads: ["prior"] }
  const x = { title: "[Q43][LEADER] Plan", branch: "ichor/q43-plan-2", questId: q.id, model: "codex/test" }
  const prior = { threadId: "prior", projectId: "checkout", title: x.title, status: "completed", settled: false,
    blockedOnThreadWait: false, waitingForInput: false, pendingBackgroundTasks: [] }
  const detail = { ...prior, branch: "ichor/q43-plan-1", activeRunId: null, pendingRequestCount: 0 }
  let rows: unknown[] = [prior], shown: unknown = detail
  const unexpected: string[] = []
  byAgent.run = async (_, script) => {
    const ok = (v: unknown) => ({ ok: true, out: JSON.stringify(v), err: "" })
    if (script.includes("thread list")) return ok(rows)
    if (script.includes("thread show")) return ok({ thread: shown })
    if (script.includes("thread configure")) return ok({ instanceId: "codex", model: "test" })
    unexpected.push(script)
    throw Error("Unexpected worker command")
  }
  save("quest", q)
  const probe = () => findWorkerStart(s, p, x)
  assert.equal(await probe(), null, "a verified earlier plan must not mask an empty lookup")
  const builder = { title: "[Q43][T7][BUILDER] Work", branch: "ichor/q43-7-3s7n8", questId: q.id, model: x.model }
  rows = [{ ...prior, title: builder.title }]
  shown = { ...detail, title: builder.title, branch: "ichor/q43-7-1y4c4" }
  assert.equal(await findWorkerStart(s, p, builder), null)
  console.log("Previously recorded completed Leader and builder on older branches allowed an empty lookup.")

  rows = [prior]
  for (const patch of [{ status: "running" }, { status: "preparing" }, { activeRunId: "active" },
    { pendingRequestCount: 1 }, { pendingRequestCount: undefined }, { pendingQuestionRequestIds: ["ask"] },
    { threadId: "other" }, { projectId: "other" }, { title: "other" }, { branch: "ichor/q42-plan-1" },
    { branch: "ichor/q43-plan-3" }, { branch: undefined }, { pendingBackgroundTasks: [{}] }]) {
    shown = { ...detail, ...patch }
    assert.equal(await probe(), undefined, JSON.stringify(patch))
  }
  shown = detail
  for (const patch of [{ waitingForInput: true }, { status: "running" }, { blockedOnThreadWait: true }, { pendingBackgroundTasks: [{}] }]) {
    rows = [{ ...prior, ...patch }]
    assert.equal(await probe(), undefined, JSON.stringify(patch))
  }
  rows = [prior]
  save("quest", { ...q, threads: [] } as Kept)
  assert.equal(await probe(), undefined)
  save("quest", q)
  shown = { ...detail, branch: x.branch }
  assert.equal((await probe())?.thread, "prior")
  console.log("An active writer, pending requests, unknown history and conflicting identity stayed protected. An exact match stayed visible.")

  shown = detail
  for (const phase of ["submit", "lookup"] as const) {
    const { questId: _, ...data } = x
    const workerStart = { ...data, phase, server: s.id, key: attemptKey(q), token: "saved", base: "origin/ichor/q43", had: 0 }
    save("quest", { ...q, workerStart } as Kept)
    await recoverWorker(p, q, workerStart)
    assert.equal((get("quest", q.id) as Kept).workerStart?.phase, phase === "submit" ? "submit" : undefined)
  }
  assert.deepEqual(unexpected, [])
  console.log("The unsent lookup returned to the queue. No unacknowledged submission was released.")

  // Q156: plan-1 settled before plan-3 looked up; own-quest completed prior attempts must not deadlock.
  const q156: Kept = {
    id: "q156", n: 156, title: "Fix", goal: "Work", state: "planning", project: p.id, round: 1, starts: 2,
    at: Date.parse("2026-12-28T11:55:00Z"), wished: Date.parse("2026-12-28T11:55:00Z"),
    threads: ["plan-1-thread"],
    agents: [{
      thread: "plan-1-thread", role: "leader", server: s.id, model: x.model,
      branch: "ichor/q156-plan-1", started: Date.parse("2026-12-28T12:00:00Z"),
      ended: Date.parse("2026-12-28T12:15:00Z"), state: "failed",
    }],
  }
  const p3 = { title: "[Q156][LEADER] Fix", branch: "ichor/q156-plan-3", questId: q156.id, model: x.model }
  const settledPrior = {
    threadId: "plan-1-thread", projectId: "checkout", title: p3.title, status: "completed", settled: true,
    createdAt: "2026-12-28T12:00:00.000Z", updatedAt: "2026-12-28T12:15:00.000Z", settledAt: "2026-12-28T12:15:00.000Z",
    latestRunId: "run:thread:plan-1-thread:ordinal:1", blockedOnThreadWait: false, waitingForInput: false, pendingBackgroundTasks: [],
  }
  const settledDetail = { ...settledPrior, branch: "ichor/q156-plan-1", activeRunId: null, pendingRequestCount: 0, runCount: 1 }
  save("quest", q156)
  rows = [settledPrior]
  shown = settledDetail
  assert.equal(await findWorkerStart(s, p, p3), null, "settled own-quest completed plan-1 must allow plan-3 lookup")
  // Also allowed when claimed in q.threads with timestamps during this quest even without q.agents.
  save("quest", { ...q156, agents: undefined } as Kept)
  assert.equal(await findWorkerStart(s, p, p3), null, "settled own-quest plan-1 started after wish must allow plan-3 lookup")
  // Negative: unclaimed recent settled thread.
  save("quest", { ...q156, threads: [], agents: undefined } as Kept)
  assert.equal(await findWorkerStart(s, p, p3), undefined, "unclaimed recent settled thread must stay blocked")
  // Negative: wrong branch, still-running, active run, queued message, or live claim.
  save("quest", q156)
  for (const patch of [
    { branch: "ichor/q155-plan-1" },
    { branch: "ichor/q156-plan-4" },
    { status: "running" },
    { activeRunId: "run:live" },
    { queuedMessageCount: 1 },
  ]) {
    shown = { ...settledDetail, ...patch }
    assert.equal(await findWorkerStart(s, p, p3), undefined, JSON.stringify(patch))
  }
  // Exact branch match on a settled thread must stay blocked (not treated as an earlier attempt).
  shown = { ...settledDetail, branch: p3.branch }
  assert.equal(await findWorkerStart(s, p, p3), undefined, "settled exact match must not be treated as earlier attempt")
  rows = [{ ...settledPrior, status: "running" }]
  shown = { ...settledDetail, status: "running" }
  assert.equal(await findWorkerStart(s, p, p3), undefined)
  rows = [settledPrior]
  shown = settledDetail
  save("quest", { ...q156, agents: [{ ...q156.agents![0]!, state: "running", ended: undefined }] } as Kept)
  assert.equal(await findWorkerStart(s, p, p3), undefined, "live agent entry must block settled own-quest thread")
  save("quest", { ...q156, leader: { server: s.id, thread: "plan-1-thread", branch: "ichor/q156-plan-1", model: x.model, link: "", started: 1 } } as Kept)
  assert.equal(await findWorkerStart(s, p, p3), undefined, "live quest.leader must block settled own-quest thread")
  console.log("Q156: settled own-quest plan-1 allowed plan-3; unclaimed, wrong-branch, running, and live claims stayed blocked.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
