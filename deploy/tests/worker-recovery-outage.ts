/** Preflight must not strand a worker or discard an unacknowledged submission. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Run, Server } from "../../src/types.ts"
const home = mkdtempSync("/tmp/ichor-outage-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { workerSlot, recoverWorker, checking, clearProbeBackoffs } = await import("../../src/engine/worker-start.ts")
  const { say } = await import("../../src/status.ts")
  const { classifyWait } = await import("../../src/waits.ts")
  const t3 = await import("../../src/t3.ts")
  const model = "codex/gpt-6.3-astra:medium"
  const p: Project = save("project", { id: "p", name: "Test", url: "https://example.invalid/test", branch: "main",
    servers: ["one"], rule: "only", push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const s = save("server", { id: "one", on: true, ssh: "one.invalid", load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } } as Server)
  const q = save("quest", { project: p.id, id: "q", n: 20, state: "planning", title: "Plan", goal: "Plan", round: 1, at: Date.now() }) as Kept
  const data = { server: s.id, title: "[Q20][LEADER] Plan", model, base: "origin/main", branch: "ichor/q20-plan-1", had: 0 }
  let lists = 0, branchFree = false, rows: unknown[] = []
  let checkout = "a", lost = false
  const row = { title: data.title, threadId: "accepted", projectId: "t3-project", status: "running" }
  let branch = data.branch
  byAgent.run = async (_, script) => {
    if (script.includes("thread list")) { lists++; return { ok: true, out: JSON.stringify(rows), err: "" } }
    if (script.includes("thread show")) return { ok: true, out: JSON.stringify({ thread: { ...row, branch } }), err: "" }
    if (script.includes("thread configure")) return { ok: true, out: JSON.stringify({ instanceId: "codex", model: "gpt-6.3-astra", options: [{ id: "reasoningEffort", value: "medium" }] }), err: "" }
    if (script.includes("@unclaimed")) return { ok: branchFree, out: "@unclaimed " + checkout.repeat(64), err: "", lost }
    throw Error("Unexpected worker command")
  }
  const pending = () => (get("quest", q.id) as Kept).workerStart
  const submit = () => workerSlot(p, q).submission(data, () => true)
  const interrupted = submit()
  const barrier = interrupted.beforeSubmit()
  const successor = { ...pending()!, token: "replacement" }
  save("quest", { ...q, workerStart: successor } as Kept)
  await assert.rejects(barrier, t3.SendCancelled)
  interrupted.cancel()
  assert.equal(pending(), successor, "a stale confirmation cannot release another intent")
  save("quest", q)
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
  const active = { ...q, state: "working" as const, began: Date.now(), workerStart: undefined }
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
  branch = old.branch
  const check = () => recoverWorker(p, active, task().workerStart!, task())
  const reload = () => { clearProbeBackoffs(); return save("task", JSON.parse(JSON.stringify(task()))) }
  // A local end time is not evidence that the previous writer stopped on T3.
  const previous = { server: s.id, thread: row.threadId, branch: "ichor/q20-1-prior", model, link: "", started: 1, ended: 2 }
  save("task", { ...t, run: previous })
  const preflight = () => workerSlot(p, active, task()).submission({ ...data, branch: old.branch }, () => true).uncertain()
  assert.equal(await preflight(), false, "a recorded writer needs an authorized handoff")
  assert.equal(task().workerStart, undefined)
  assert.deepEqual(task().run, previous)
  assert.deepEqual(task().parked, t.parked)
  // Even after detaching the local run, its live sibling must prevent a retry.
  save("quest", { ...active, threads: [previous.thread],
    agents: [{ ...previous, role: "builder", n: t.n, state: "done" }] } as Kept)
  save("task", t)
  assert.equal(await preflight(), true)
  const blocked = task().workerStart!
  assert.equal(blocked.phase, "lookup")
  assert.ok(blocked.lookupReceipt)
  branch = previous.branch
  rows = [row]
  const before = lists
  assert.ok("wait" in await check())
  assert.equal(lists, before + 1)
  assert.equal(task().workerStart, blocked, "a running same-title sibling must block even a proven unsent retry")
  assert.equal(task().tries, 0)
  assert.deepEqual(task().parked, t.parked)
  save("quest", active)
  rows = []
  branch = old.branch
  save("task", { ...t, workerStart: old } as KeptTask)
  const now = Date.now
  let clock = now()
  Date.now = () => clock
  try {
    await check()
    clock += 60_000
    await check()
    assert.ok(task().workerStart, "two negative checks cannot establish non-submission")
    rows = [row, { ...row, threadId: "ambiguous" }]
    assert.ok("wait" in await check())
    rows = [row]
    reload()
    assert.equal((await check() as Run).thread, row.threadId, "a late legacy launch can still be adopted")
    rows = []
    save("task", t)
    const lookup = workerSlot(p, active, task()).submission({ ...data, branch }, () => true)
    await lookup.uncertain()
    const receipt = task().workerStart!
    const legacy = { ...receipt, phase: undefined }
    save("task", { ...t, workerStart: { ...legacy, base: "changed" } } as KeptTask)
    clock += 600_000
    await check()
    clock += 60_000
    await check()
    assert.ok(task().workerStart, "a receipt for a different checkout cannot authorize a retry")
    save("task", { ...t, workerStart: legacy } as KeptTask)
    reload()
    for (const [free, ref, interrupted] of [[true, "a", false], [true, "b", false], [false, "b", false],
      [true, "b", false], [true, "b", true], [true, "b", false]] as const) {
      branchFree = free
      checkout = ref
      lost = interrupted
      clock += 60_000
      await check()
      assert.ok(task().workerStart, "changed, occupied and interrupted checkout probes break the pair")
    }
    clock += 60_000
    await check()
    assert.ok(!task().workerStart)
    assert.deepEqual(task().parked, t.parked)
    assert.equal(task().tries, 0)
  } finally { Date.now = now }
  console.log("Only a bound lookup receipt and two clean checkout probes released a phase-less record.")

  const { spyOn } = await import("bun:test")
  const probe = spyOn(t3, "findWorkerStart")
  clock = now()
  Date.now = () => clock
  try {
    const slow = Promise.withResolvers<null>()
    probe.mockImplementationOnce(() => slow.promise).mockResolvedValueOnce(undefined)
    const queue = () => workerSlot(p, active, task()).submission({ ...data, branch }, () => true)
    await queue().uncertain()
    const first = check()
    await check()
    slow.resolve(null)
    await first
    assert.ok(task().workerStart, "an older negative must not overrule a newer inconclusive read")
    const late = Promise.withResolvers<Run>()
    probe.mockImplementationOnce(() => late.promise)
    clock += 2_000 // The newer inconclusive read installed a probe delay.
    const waiting = check()
    assert.equal(probe.mock.calls.length, 3, "the stale reply must come from an in-flight lookup")
    const exact = { thread: row.threadId, branch, server: s.id, link: "", model, started: Date.now() }
    const replace = { ...task().workerStart!, phase: "submit" as const }
    save("task", { ...task(), workerStart: replace } as KeptTask)
    late.resolve(exact)
    assert.ok("wait" in await waiting, "a stale exact reply cannot adopt a rewritten intent")
    assert.ok("wait" in await recoverWorker(p, active, { ...replace, phase: "lookup" }, task()))
    probe.mockResolvedValue(exact)
    for (const replacement of [{ ...s, ssh: "replacement.invalid" }, { ...s, proxied: true as const },
      { ...s, rented: { instance: "other", made: 1, project: p.id, state: "awake" as const } }]) {
      save("server", replacement)
      reload()
      assert.ok("wait" in await check())
    }
    save("server", s)
    const moved = save("project", { ...p, url: p.url + "/other" })
    assert.ok("wait" in await recoverWorker(moved, active, task().workerStart!, task()))
    save("project", p)
    assert.equal((await check() as Run).thread, exact.thread)
    save("task", t)
    const rent = save("server", { ...s, rented: { instance: "old", made: 1, project: p.id, state: "awake" } })
    save("quest", { ...active, began: undefined } as Kept)
    await assert.rejects(queue().beforeSubmit(), t3.SendCancelled)
    assert.equal(task().workerStart, undefined, "no launch before the quest branch is ready")
    save("quest", active)
    await queue().beforeSubmit()
    reload()
    save("server", { ...rent, rented: { ...rent.rented!, instance: "new" } })
    assert.ok("wait" in await check())
    save("server", s)
    save("task", t)
    probe.mockResolvedValue(null)
    for (let i = 0; i < 4; i++) {
      await queue().uncertain()
      reload()
      const result = await check()
      assert.equal(!!task().workerStart, i === 3)
      if (i === 3) assert.ok("wait" in result && result.owner, "the fourth repair requires owner review")
    }
    probe.mockResolvedValue(exact)
    clock += 2_000
    assert.equal((await check() as Run).thread, exact.thread, "the repair cap never stops passive adoption")
    assert.deepEqual(task().parked, t.parked)
    assert.equal(task().tries, 0)
  } finally { Date.now = now; probe.mockRestore() }
  console.log("Stale reads, replaced workers and a moved project stayed protected across document reloads.")

  const { agent } = await import("../../src/engine/threads.ts")
  const launch = spyOn(t3, "start")
  try {
    save("quest", q)
    const start = () => agent(p, "leader", q.id, { ...data, message: () => "Plan" })
    launch.mockImplementationOnce(async () => { throw new t3.WorkerStartUnknown() })
    assert.ok("wait" in await start())
    assert.equal(pending()?.phase, "lookup")
    assert.ok("wait" in await start())
    assert.equal(pending(), undefined)
    launch.mockImplementationOnce(async () => { throw new t3.SendCancelled() })
    assert.ok("wait" in await start())
    assert.equal(pending(), undefined)
    launch.mockImplementationOnce(async (_, __, x) => {
      await x.beforeSubmit!()
      throw new t3.SendCancelled("Interrupted while waiting for the worker")
    })
    assert.ok("wait" in await start())
    assert.equal(pending()?.phase, "submit", "cancellation after handoff needs evidence the guard stopped it")
    save("quest", q)
    launch.mockImplementationOnce(async (_, __, x) => {
      await x.beforeSubmit!()
      throw Error("Codex usage limit reached")
    })
    assert.ok("wait" in await start())
    assert.equal(pending()?.phase, "submit")
    save("quest", JSON.parse(JSON.stringify(get("quest", q.id))))
    assert.ok("wait" in await start())
    assert.equal(launch.mock.calls.length, 4)
    assert.equal(pending()?.phase, "submit")
  } finally { launch.mockRestore() }
  console.log("Guard cancellation sent nothing. A model error after confirmation did not authorize another writer.")
  lists = 0
  await Promise.all(Array.from({ length: 20 }, () => t3.findWorkerStart(s, p, data)))
  assert.equal(lists, 1)
  const w = checking(s.id)
  assert.notEqual(classifyWait(q,w,undefined).key, "server:full")
  assert.match(say({ ...q, why: w.wait, events: [{ what: "waits", cause: "room", at: q.at, why: w.wait }] }, []).now, /Checking whether/)
  console.log("20 simultaneous lookups shared one listing. The status describes recovery.")
} finally { rmSync(home, { recursive: true, force: true }) }
