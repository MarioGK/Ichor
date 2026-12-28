import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync("/tmp/ichor-scout-queue-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { keepHour } = await import("../../src/engine/hour.ts")
  const { planning } = await import("../../src/engine/planning.ts")
  const { attemptKey } = await import("../../src/engine/worker-start.ts")
  const { originOf, lookupReceipt } = await import("../../src/engine/legacy-start.ts")
  const { WORKER_QUEUE } = await import("../../src/status/shared.ts")
  const at = Date.now(), model = "codex/test"
  const p = save("project", { id: "p", name: "Test", url: "https://example.invalid/test", branch: "main",
    servers: [], rule: "any", push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const s = save("server", { id: "original", on: true, ssh: "original.invalid", agent: { joined: 1, connected: true },
    load: { at, online: true, cores: 8, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  const q: Kept = { id: "q", project: p.id, n: 89, state: "working", title: "Review", goal: "Research", round: 1, starts: 2,
    at: at - 451 * 60_000, clock: { from: at - 451 * 60_000 }, why: WORKER_QUEUE, threads: ["earlier"],
    agents: [{ role: "leader", server: s.id, branch: "ichor/q89-plan-2", thread: "earlier", started: at-5000, ended: at-3000, state: "done", model }] }
  save("quest", q)
  const a: KeptTask = { id: "a", quest: q.id, n: 3, state: "waiting", title: "Research", role: "scout", brief: "Read", after: [], tries: 0 }
  const key = attemptKey(q,a)
  const completed = save("task", { ...a, id: "b", n: 1, role: "builder", state: "done", commit: "abc" })
  save("task", { ...a, id: "c", n: 4, role: "builder", after: [1,3] })
  save("task", { ...a, workerRepairs: { key, count: 1, scoutQueuedAt: at } } as KeptTask)
  assert.equal(keepHour(p,q), false, "A recovered scout must get a dispatch opportunity even after 451 minutes")
  save("task", { ...a, state: "done", tries: 1, workerRepairs: { key, count: 1, scoutQueuedAt: at } } as KeptTask)
  assert.equal(keepHour(p, q), false, "A quick scout must leave time to dispatch the dependent")
  save("task", { ...a, workerRepairs: { key, count: 1, scoutQueuedAt: at - 3600_000 } } as KeptTask)
  assert.equal(keepHour(p,q), true, "Dispatch grace expires")
  save("task", { ...get("task",a.id)!, workerRepairs: { key, count: 1 } } as KeptTask)
  const expired = get("quest",q.id) as Kept
  assert.equal(expired.state,"planning")
  const x = { phase: "lookup" as const, server: s.id, key: attemptKey(expired), token: "01a2ba0cf6dd594310259670", origin: originOf(s,p),
    branch: "ichor/q89-plan-3", base: "origin/ichor/q89", title: "[Q89][LEADER] Review", model, had: 0 }
  const intent = { ...x, lookupReceipt: lookupReceipt(x) }
  let rows = [{ title: x.title, threadId: "earlier", status: "completed", projectId: "uuid", settled: true }]
  const original = rows
  let active: string | null = null
  byAgent.run = async (_, script) => {
    if (script.includes("thread list")) return { ok: true, out: JSON.stringify(rows), err: "" }
    if (script.includes("thread show")) return { ok: true, out: JSON.stringify({ messages: [],
      thread: { ...original[0], branch: "ichor/q89-plan-2", activeRunId: active, pendingRequestCount: 0 } }), err: "" }
    return { ok: false, out: "", err: "unavailable" }
  }
  const check = async (workerStart: Kept["workerStart"]) => {
    const current = save("quest", { ...expired, workerStart } as Kept) as Kept
    await planning(p,current)
    return (get("quest",q.id) as Kept).state
  }
  assert.equal(await check({ ...intent, phase: "submit" }), "planning")
  assert.equal(await check({ ...intent, lookupReceipt: "changed" }), "planning")
  rows = [...original, { ...original[0]!, threadId: "unknown", status: "running" }]
  assert.equal(await check(intent), "planning")
  rows = original
  active = "late"
  assert.equal(await check(intent), "planning")
  active = null
  assert.equal(await check(intent), "working")
  assert.equal((get("quest",q.id) as Kept).workerStart,undefined)
  assert.equal(get("task","b"),completed)
  assert.equal(get("task","a")!.state,"waiting")
  assert.equal(get("task","c")!.state,"waiting")
  assert.equal((get("task","a") as KeptTask).workerRepairs?.count,1)
  assert.equal((get("quest",q.id) as Kept).starts,2)
  console.log("451-minute scout wait retained both the completed work and dependent task. Only a verified unsent replan resumed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
