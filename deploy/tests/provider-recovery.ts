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
  assert.equal(waiting.providerRecovery?.providerRetryAt, delayed)
  assert.equal(waiting.providerRecovery?.retryAt, undefined)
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
    return { state: "clear", why: "Preserved", evidence: [{ ...run, runId: "turn", status: "completed",
      active: false, ownership: "Original", saved: "a".repeat(40) }] }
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
  save("server", { id: run.server, on: true, ssh: "worker.invalid" })
  const launch = async () => {
    const task = await recoverProvider(p, q, read(), "429", clear)
    if (!task) return
    const slot = workerSlot(p, q, task)
    const intent = slot.submission({ title: "Replacement", model, server: run.server, branch: "replacement", base: "origin/main", had: 0 }, () => true)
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

  const { providerWait } = await import("../../src/engine/provider-wait.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { closeRetryQuestions } = await import("../../src/engine/retry-flight.ts")
  const stall = { kind: "stalled" as const, at: Date.now(), runCount: 1, repeats: 2, failureClass: "usage_limit" as const,
    retryDelayMs: 1_800_000, maxAttempts: null }
  const facts = providerWait(stall)
  const turn = "original:ordinal:1"
  const originalRun = { ...run, heard: 0 }
  const due = () => restart({ ...read(), providerRecovery: { ...read().providerRecovery!, retryAt: 1 } })
  for (const stop of ["denied", "unconfirmed"] as const) {
    save("quest", q)
    restart({ ...t, run: originalRun })
    let interrupts = 0, launches = 0, checks = 0
    const edits = new Set<string>()
    let status = "active"
    const worker: typeof reconcileWriter = async (_, __, task, mode) => {
      checks++
      if (mode === "recover") {
        interrupts++
        edits.add("uncommitted change")
      }
      const runId = status === "changed" ? "other:ordinal:2" : turn
      const active = status === "active"
      const evidence = [{ ...run, runId, ownership: "Current task run", active, status: active ? "running" : "completed",
        saved: status === "unsaved" ? undefined : "a".repeat(40) }]
      if (mode === "recover") return { state: "blocked", why: "Stop failed.", stop, runId, evidence }
      assert.equal(task.run?.thread, run.thread)
      if (status === "unknown") return { state: "blocked", why: "No authoritative status.", evidence: [] }
      if (active) return { state: "owned", why: "STOP queued.", runId, evidence }
      return { state: "clear", why: "Terminal.", runId, evidence }
    }
    const check = () => recoverProvider(p, q, read(), facts.why, worker, facts.retryAt)
    const data = { title: "Replacement", model: "codex/gpt-6.3-astra:medium", server: run.server,
      branch: "ichor/q1-1-new", base: "origin/main", had: 0 }
    const dispatch = async () => {
      const next = await check()
      if (!next) return
      await workerSlot(p, q, next).submission(data, () => true).beforeSubmit()
      launches++
    }
    await Promise.all([dispatch(), dispatch()])
    const blocked = restart(read())
    assert.equal(blocked.providerRecovery?.runId, turn)
    assert.equal(blocked.providerRecovery?.providerRetryAt, stall.at + stall.retryDelayMs)
    assert.ok(blocked.providerRecovery!.retryAt! < facts.retryAt!)
    assert.match(currentWait(p, q)!.wait, /usage_limit.*30 minutes.*No provider retry limit/)
    assert.ok(currentWait(p, q)!.wait.includes(new Date(facts.retryAt!).toISOString()))
    await observe(undefined)
    await observe({ ...stall, kind: "quota" })
    assert.equal(read().providerRecovery?.stop, stop)
    assert.equal(checks, 1)
    for (const reason of ["thread was not found", "unavailable"]) {
      looks.clear()
      byAgent.run = async () => ({ ok: false, out: "", err: reason })
      await taskStep(q.id, t.id)
      assert.deepEqual(read(), blocked)
    }
    for (status of ["active", "unknown", "changed", "unsaved"]) {
      const before = due()
      assert.equal(resetTaskForRetry(resetTaskForRetry(before)), before)
      await Promise.all([dispatch(), dispatch()])
      const held = restart(read())
      assert.equal(held.state, "running")
      assert.deepEqual(held.run, originalRun)
      assert.equal(held.tries, 1)
      assert.equal(held.providerRecovery?.attempts, 0)
      assert.equal(held.providerRecovery?.runId, turn)
      assert.equal(held.providerRecovery?.stop, stop)
      assert.equal(held.providerRecovery?.providerRetryAt, facts.retryAt)
      assert.match(currentWait(p, q)!.wait, stop === "denied" ? /runtime_mode_escalation_denied/ : /unconfirmed/)
      assert.equal(get("quest", q.id)?.why, currentWait(p, q)?.wait)
      assert.equal(launches, 0)
      assert.equal(interrupts, 1)
      assert.equal(edits.size, 1)
    }
    const pending: Kept = { ...q, questions: [{ id: "reply", n: 1, task: 1, who: "task",
      server: run.server, thread: run.thread, state: "answered", answer: "Continue", at: 1, parts: [], kind: "asked", about: "other" }] }
    save("quest", pending)
    closeRetryQuestions(pending)
    status = "terminal"
    const held = due()
    await dispatch()
    assert.equal(get("quest", q.id)?.questions?.[0]?.answer, "Continue")
    assert.ok(!get("quest", q.id)?.questions?.[0]?.sent)
    const words = ["Keep my edits"]
    save("quest", { ...pending, words, questions: [] })
    await dispatch()
    assert.equal(read(), held)
    assert.deepEqual(get("quest", q.id)?.words, words)
    assert.equal(launches, 0)
    save("quest", q)
    await Promise.all([dispatch(), dispatch()])
    assert.equal(read().providerRecovery?.attempts, 1)
    assert.equal(read().parked?.branch, run.branch)
    assert.equal(read().tries, 0)
    due()
    const readyToSend = await check()
    assert.ok(readyToSend)
    const stale = workerSlot(p, q, readyToSend).submission(data, () => true)
    save("quest", pending)
    await assert.rejects(stale.beforeSubmit())
    assert.equal(read().workerStart, undefined)
    save("quest", q)
    await Promise.all([dispatch(), dispatch()])
    restart(read())
    await dispatch()
    assert.equal(read().workerStart?.phase, "submit")
    assert.deepEqual({ interrupts, launches, edits: edits.size }, { interrupts: 1, launches: 1, edits: 1 })

    // A late exact match consumes the persisted submit intent without another launch.
    const row = { threadId: "replacement-" + stop, title: data.title, projectId: "project", status: "running", branch: data.branch }
    byAgent.run = async (_, script) => {
      if (script.includes("thread list")) return { ok: true, out: JSON.stringify([row]), err: "" }
      if (script.includes("thread show")) return { ok: true, out: JSON.stringify({ thread: row }), err: "" }
      if (script.includes("thread configure")) return { ok: true, out: JSON.stringify({ instanceId: "codex",
        model: "gpt-6.3-astra", options: [{ id: "reasoningEffort", value: "medium" }] }), err: "" }
      throw Error("Unexpected command during adoption")
    }
    await Promise.all([taskStep(q.id, t.id), taskStep(q.id, t.id)])
    assert.equal(read().run?.thread, row.threadId)
    assert.equal(read().workerStart, undefined)
    assert.equal(read().tries, 1)
    assert.equal(read().providerRecovery?.attempts, 1)
    assert.equal(read().providerRecovery?.stop, undefined)
    console.log(stop, { interrupts, launches, preserved: edits.size, attempts: read().providerRecovery?.attempts })

    restart({ ...blocked, role: "scout" })
    looks.clear()
    byAgent.run = async () => ({ ok: true, err: "", out: JSON.stringify({
      thread: { threadId: run.thread, status: "completed", link: "", runCount: 1 },
      messages: [{ role: "assistant", text: JSON.stringify({ done: true, summary: "Finished" }) }],
    }) })
    await taskStep(q.id, t.id)
    assert.equal(read().state, "done")
    assert.equal(read().providerRecovery, undefined)
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
