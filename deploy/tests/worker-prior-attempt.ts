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
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
