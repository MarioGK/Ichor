/** Durable claims, a simulated writer and the actual worker submission barrier. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { reconcileWriter } from "../../src/engine/worker-ownership.ts"
import type { Look } from "../../src/t3.ts"

const home = mkdtempSync("/tmp/ichor-provider-recovery-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { resetTaskForRetry } = await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { taskStep, tooSlow } = await import("../../src/engine/part.ts")
  const { workerSlot } = await import("../../src/engine/worker-start.ts")
  const { taskWaits, currentWait } = await import("../../src/engine/waits.ts")
  const { looks } = await import("../../src/engine/threads.ts")
  const model = "codex/test"
  const p = save("project", { id: "p", name: "Recovery", url: "https://example.invalid/test", branch: "main",
    servers: [], rule: "any", push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const q: Kept = { id: "q", project: p.id, n: 1, state: "working", round: 1, title: "Test", goal: "Test", at: 1, began: 1 }
  save("quest", q)
  const run = { thread: "original", started: 1, model, link: "", server: "s", branch: "ichor/q1-1-original" }
  const t: KeptTask = { id: "part", n: 1, title: "Build", brief: "Build", state: "running", after: [], quest: q.id, tries: 1, run }
  const read = () => get("task", t.id) as KeptTask
  const restart = (task: KeptTask) => {
    taskWaits.clear()
    save("task", JSON.parse(JSON.stringify(task)))
    return read()
  }
  const observe = async (provider: Look["provider"]) => {
    looks.set(run.thread, { at: Date.now(), started: run.started, look: { state: "busy", text: "", link: "", provider } })
    await Promise.all([taskStep(q.id, t.id), taskStep(q.id, t.id)])
  }
  restart(t)
  await tooSlow(q, read(), run)
  assert.deepEqual(read(), t)
  const reset = Date.now() + 1_800_000
  await observe({ kind: "quota", at: 2, runCount: 1, reason: "HTTP 429", retryAt: reset })
  const delayed = reset + 60_000
  await observe({ kind: "quota", at: 3, runCount: 1, reason: "HTTP 429", retryAt: delayed })
  const waiting = restart(read())
  assert.equal(waiting.providerRecovery?.retryAt, delayed)
  assert.match(currentWait(p, q)!.wait, /HTTP 429/)
  assert.equal(get("quest", q.id)?.why, waiting.providerRecovery?.why)
  await observe({ kind: "stalled", at: 4, runCount: 1, repeats: 2, reason: "HTTP 429" })
  assert.deepEqual(read(), waiting)
  await observe({ kind: "progress", at: 5, runCount: 1 })
  assert.equal(read().providerRecovery, undefined)
  assert.equal(get("quest", q.id)?.why, undefined)
  console.log("Long work retained, delayed quota restored, progress cleared the quest wait.")

  const { recoverProvider } = await import("../../src/engine/provider-recovery.ts")
  const modes: string[] = []
  let writers = 1, submissions = 0
  const clear: typeof reconcileWriter = async (_, __, task, mode) => {
    modes.push(mode)
    assert.ok(task.providerRecovery?.token)
    assert.equal(task, read())
    if (mode === "recover") {
      assert.equal(task.providerRecovery.phase, "preserving")
      assert.equal(resetTaskForRetry(task), task)
      writers = 0
    }
    return { state: "clear", why: "Preserved", evidence: [] }
  }
  for (const state of ["owned", "blocked"] as const) {
    const task = restart(t)
    await recoverProvider(p, q, task, "Checking", async () => ({ state, why: state, evidence: [] }))
    assert.equal(read().state, "running")
    assert.equal(read().providerRecovery?.attempts, 0)
    assert.equal(currentWait(p, q)?.wait, state)
    await recoverProvider(p, q, read(), "Checking", clear)
    assert.equal(modes.length, 0)
  }
  const original = restart(t)
  await Promise.all([recoverProvider(p, q, original, "429", clear), recoverProvider(p, q, read(), "429", clear)])
  assert.deepEqual(modes, ["recover"])
  assert.equal(read().providerRecovery?.attempts, 1)
  assert.equal(read().state, "waiting")
  const backoff = restart(read())
  assert.equal(await recoverProvider(p, q, backoff, "429", clear), undefined)
  const ready = restart({ ...backoff, providerRecovery: { ...backoff.providerRecovery!, retryAt: 1 } })
  const { byAgent } = await import("../../src/servers.ts")
  const revision = "a".repeat(16)
  save("server", { id: run.server, on: true, ssh: "worker.invalid",
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 4, totalGb: 8, diskGb: 100 } })
  byAgent.run = async (s, script, env) => {
    assert.equal(s.id, run.server)
    assert.ok(script.includes("statev2.sqlite"))
    assert.equal(env.THREAD, run.thread)
    assert.equal(env.BRANCH, run.branch)
    assert.equal(writers, 0)
    return { ok: true, out: "@terminal " + revision, err: "" }
  }
  const launch = async () => {
    const task = await recoverProvider(p, q, read(), "429", clear)
    if (!task) return
    const slot = workerSlot(p, q, task)
    const intent = slot.submission({ title: "Replacement", model, server: run.server, branch: "replacement" + revision, base: "origin/main", had: 0 }, () => true)
    await intent.beforeSubmit()
    assert.equal(writers, 0)
    writers++
    submissions++
  }
  assert.equal(ready.run?.thread, run.thread)
  await Promise.all([launch(), launch()])
  const submitted = restart(read())
  assert.equal(submitted.workerStart?.phase, "submit")
  assert.equal(resetTaskForRetry(submitted), submitted)
  await launch()
  assert.equal(submissions, 1)
  assert.equal(writers, 1)
  console.log("Concurrent recoveries and restart after submit:", { writers, submissions, modes })

  for (const phase of ["checking", "preserving"] as const) {
    modes.length = 0
    const task = restart({ ...t, providerRecovery: { phase, started: 1, thread: run.thread, token: "old", why: "429", attempts: 2 } })
    await recoverProvider(p, q, task, "429", clear)
    assert.deepEqual(modes, phase === "checking" ? ["inspect", "recover"] : ["inspect"])
    assert.equal(read().providerRecovery?.attempts, 3)
  }
  modes.length = 0
  const replacement = restart({ ...t, run: { ...run, thread: "replacement" },
    providerRecovery: { phase: "waiting", started: 1, thread: "replacement", why: "", attempts: 3 } })
  await recoverProvider(p, q, replacement, "HTTP 429", clear)
  await recoverProvider(p, q, restart(read()), "HTTP 429", clear)
  assert.equal(modes.length, 0)
  assert.match(currentWait(p, q)!.wait, /three attempts.*HTTP 429/)
  const changed = restart(t)
  await recoverProvider(p, q, changed, "429", async () => {
    save("task", { ...t, run: { ...run, thread: "other" } })
    return { state: "clear", why: "old", evidence: [] }
  })
  assert.equal(read().run?.thread, "other")
  assert.equal(read().state, "running")
  console.log("Interrupted claims reconciled, fourth recovery blocked, changed identity retained.")
  // A completed assistant response can be a pure quota error. Re-read the
  // exact message, inventory, terminal state and files before releasing it.
  const draining = save("server", { ...get("server", run.server)!, on: false, agent: { joined: 1, connected: true },
    rented: { project: p.id, instance: "draining", state: "awake", made: 1, drain: true } })
  const observed = "You hit your usage limit."
  let fault = "", saves = 0, confirmations = 0
  const row = { threadId: run.thread, projectId: "workspace", title: "[Q1][T1][BUILDER] Build",
    worktreePath: "/work", status: "completed", runCount: 1, latestRunId: "turn", activeRunId: null,
    branch: run.branch, createdAt: "2026-01-01", updatedAt: "2026-01-02", pendingRequestCount: 0 }
  const ok = (out: string) => ({ ok: true, out, err: "" })
  byAgent.run = async (s, script, env) => {
    assert.equal(s.id, run.server)
    if (script.includes("thread list")) return ok(JSON.stringify([row]))
    if (script.includes("thread show")) {
      const first = !!env.PROVIDER_SIGNAL
      const text = !first && (fault === "answer" || (fault === "late" && saves))
        ? '{"done":true}' : observed
      const message = { role: !first && fault === "user" ? "user" : "assistant", text,
        runId: !first && fault === "old" ? "older" : "turn" }
      return ok(JSON.stringify({ thread: { ...row,
        ...(!first && fault === "pending" && { pendingApprovalCount: 1 }),
        ...(!first && fault === "active" && { activeRunId: "other" }),
        ...(!first && fault === "rerun" && { runCount: 2 }) }, messages: [message] }))
    }
    if (script.includes("statev2.sqlite")) {
      confirmations++
      if (fault === "queued") return ok("")
      return ok("@terminal " + (fault === "revision" && saves ? "f".repeat(16) : revision))
    }
    if (script.includes("@writer")) {
      if (env.SAVE) {
        saves++
        return ok(fault === "backup" ? "" : "@saved " + "b".repeat(40))
      }
      return ok("@writer " + "c".repeat(64) + " changed " + (saves ? "b".repeat(40) : "none"))
    }
    throw Error("Recovery must not dispatch or interrupt a worker")
  }
  const checkQuota = async () => {
    saves = confirmations = 0
    looks.delete(run.thread)
    restart(t)
    await taskStep(q.id, t.id)
    return read()
  }
  for (fault of ["old", "user", "answer", "active", "pending", "rerun", "backup", "late", "queued", "revision"]) {
    const task = await checkQuota()
    assert.equal(task.state, "running", fault)
    assert.equal(task.providerRecovery?.attempts, 0, fault)
  }
  fault = ""
  const queued = await checkQuota()
  assert.equal(queued.state, "waiting", queued.providerRecovery?.why)
  assert.equal(queued.providerRecovery?.attempts, 1)
  assert.equal(queued.parked?.verifyTerminal, true)
  assert.equal(saves, 1)
  assert.equal(confirmations, 2)
  assert.equal(workerSlot(p, q, queued).eligible(draining, model), false)
  save("server", { ...draining, agent: { ...draining.agent!, connected: false } })
  assert.equal((await checkQuota()).state, "running")
  assert.equal(saves, 0)
  save("server", { ...draining, on: true, rented: undefined, agent: undefined })
  assert.equal((await checkQuota()).state, "waiting")
  assert.equal(saves, 1)
  console.log("A completed quota-only turn on a connected draining worker was saved and requeued once. Changed answers, pending work and disconnects stayed protected.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
