/** Preflight must not strand a worker or discard an unacknowledged submission. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"
const home = mkdtempSync("/tmp/ichor-outage-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { workerSlot, recoverWorker, checking } = await import("../../src/engine/worker-start.ts")
  const { say } = await import("../../src/status.ts")
  const { classifyWait } = await import("../../src/waits.ts")
  const t3 = await import("../../src/t3.ts")
  const p = save("project", { id: "p", name: "Test", url: "https://example.invalid/test", branch: "main", servers: [] } as unknown as Project)
  const s = save("server", { id: "one", on: true, ssh: "one.invalid", load: { online: true } } as Server)
  const q = save("quest", { project: p.id, id: "q", n: 20, state: "planning", title: "Plan", goal: "Plan", round: 1, at: Date.now() }) as Kept
  const data = { server: s.id, title: "[Q20][LEADER] Plan", model: "codex/test", base: "origin/main", branch: "ichor/q20-plan-1", had: 0 }
  let lists = 0, branchFree = false, rows: unknown[] = []
  byAgent.run = async (_, script) => {
    if (script.includes("thread list")) { lists++; return { ok: true, out: JSON.stringify(rows), err: "" } }
    if (script.includes("@unclaimed")) return { ok: branchFree, out: branchFree ? "@unclaimed" : "", err: "" }
    throw Error("Unexpected worker command")
  }
  const pending = () => (get("quest", q.id) as Kept).workerStart
  const submit = () => workerSlot(p, q).submission(data, () => true)
  await submit().uncertain()
  await recoverWorker(p, q, pending()!)
  assert.equal(pending(), undefined, "a confirmed empty preflight must return to normal scheduling")
  await submit().beforeSubmit()
  const sent = pending()!
  branchFree = true
  await recoverWorker(p, q, sent)
  assert.equal(pending()?.token, sent.token, "an empty list cannot clear a submission")
  console.log("Unsent start returned to the queue. Unacknowledged send stayed protected.")
  const t: KeptTask = { id: "t", quest: q.id, n: 1, state: "waiting", title: "Task", role: "builder", brief: "Build", after: [], tries: 0, parked: { thread: "old", branch: "saved" } }
  const active = { ...q, state: "working" as const, workerStart: undefined }
  save("quest", active)
  save("task", t)
  const old = { ...data, branch: "ichor/q20-1-abc", token: (Date.now()-600_000).toString(16).padStart(12,"0")+"123456abcdef", key: JSON.stringify([p.id,q.id,0,[t.id,t.role,0,null,0]]) }
  const task = () => get("task", t.id) as KeptTask
  save("task", { ...t, workerStart: old } as KeptTask)
  const { collectStoreThreads, chooseIchorThread } = await import("../../src/threads.ts")
  const snapshot = collectStoreThreads({ projects: [p], quests: [active], tasks: [task()], routines: [] })
  const updatedAt = new Date(1).toISOString()
  for (const [title, threadId] of [[old.title, "candidate"], ["[Q20] parked", "old"]] as const) {
    const decision = chooseIchorThread({ title, threadId, updatedAt, createdAt: updatedAt, status: "completed", link: "" },
      { now: Date.now(), project: p, byId: new Map(), branches: new Map(), snapshot, godProtected: new Set(), keepIds: new Set() })
    assert.equal(decision.action, "skip")
  }
  console.log("Scheduled cleanup protected the candidate launch and parked thread.")
  const check = () => recoverWorker(p, active, old, task())
  const now = Date.now
  let clock = now()
  Date.now = () => clock
  try {
    branchFree = false
    await check()
    assert.ok(task().workerStart)
    branchFree = true
    clock += 60_000
    await check()
    assert.ok(task().workerStart)
    clock += 60_000
    await check()
    assert.ok(!task().workerStart)
    assert.deepEqual(task().parked, t.parked)
    assert.equal(task().tries, 0)
  } finally { Date.now = now }
  console.log("Legacy retry required two clean checks on the original worker. Saved edits and tries survived.")
  lists = 0
  await Promise.all(Array.from({ length: 20 }, () => t3.findWorkerStart(s, p, data)))
  assert.equal(lists, 1)
  const w = checking(s.id)
  assert.notEqual(classifyWait(q,w,undefined).key, "server:full")
  assert.match(say({ ...q, why: w.wait, events: [{ what: "waits", cause: "room", at: q.at, why: w.wait }] }, []).now, /Checking whether/)
  console.log("20 simultaneous lookups shared one listing. The status describes recovery.")
} finally { rmSync(home, { recursive: true, force: true }) }
