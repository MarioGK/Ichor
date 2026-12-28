/** Restart from stored task intents, with no remembered placement results. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-worker-waits-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent, place, room } = await import("../../src/servers.ts")
  const { currentWait, taskWaits, updateQuestWait, wait } = await import("../../src/engine/waits.ts")
  const { attemptKey, checking } = await import("../../src/engine/worker-start.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const { classifyWait, waitsTick } = await import("../../src/waits.ts")
  const { openWait, say, waitLine } = await import("../../src/status.ts")
  const { slowHelp, stepIsHeld } = await import("../../src/stuck.ts")
  const { defaults } = await import("../../src/rent-money.ts")
  const model = "codex/gpt-6.3-astra:medium", at = Date.now()
  const server = (freeGb: number): Server => save("server", { id: "one-1.test", ssh: "one.invalid", on: true,
    load: { at, online: true, cores: 8, load1: 0, freeGb, totalGb: 16, diskGb: 100 } })
  const s = server(12)
  const p: Project = save("project", { id: "p", name: "Test", url: "https://example.invalid/test", branch: "main",
    rule: "only", servers: [s.id], push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const q: Kept = { id: "q", project: p.id, n: 20, state: "working", title: "Build", goal: "Build", round: 1, at, began: at }
  const first: KeptTask = { id: "a", quest: q.id, n: 1, title: "A", brief: "Write", role: "builder", tries: 0, state: "waiting", after: [] }
  const second: KeptTask = { ...first, id: "b", n: 2, title: "B" }
  const start = { server: s.id, model, title: "[Q20] B", branch: "ichor/q20-2-b", base: "origin/main",
    had: 0, key: attemptKey(q, second), token: "pending" }
  const pending: KeptTask = { ...second, workerStart: start }
  const quest = () => get("quest", q.id)!
  const tasks = () => [get("task", first.id)!, get("task", second.id)!]
  const visible = () => say(quest(), tasks()).now
  const check = checking(s.id)
  const leader: Kept = { ...q, state: "planning", workerStart: { ...start, key: attemptKey(q) } }
  save("quest", leader)
  waitsTick()
  assert.equal(quest().wait?.key, "worker:checking")
  assert.equal(say(quest(), []).now, check.wait)
  save("quest", q)
  save("task", first)
  save("task", pending)
  assert.ok(room(s, q.id) > 0)
  assert.equal(taskWaits.size, 0)
  assert.deepEqual(currentWait(p, q), check)
  assert.equal(currentWait({ ...p, models: { ...p.models, party: "" } }, q)?.cause, "owner")
  assert.equal(currentWait(p, { ...q, behind: [19] }), undefined)

  const full = { wait: "All servers are full.", cause: "room" } as const
  const blocked = save("settings", { id: "main", rent: { ...defaults, on: true },
    rent_state: { at, day_usd: 0, month_usd: 0, halted: true, why: "private provider diagnostic" } })
  assert.equal(classifyWait(q, full, blocked).key, "rent:halted")
  assert.deepEqual(classifyWait(q, check, blocked), { key: "worker:checking", cause: "room", owner: false })
  save("quest", { ...q, why: full.wait, events: [{ what: "waits", cause: "room", at, why: full.wait }],
    wait: { n: 1, at, key: "rent:halted", cause: "room", group: "rent", rentWhy: "private provider diagnostic" } })
  waitsTick()
  assert.equal(quest().wait?.key, "worker:checking")
  assert.equal(visible(), check.wait)
  assert.ok(waitLine(quest(), tasks()).startsWith(check.wait))
  const restored = quest().wait
  wait(quest(), full, first.id)
  assert.deepEqual(quest().wait, restored)
  assert.equal(visible(), check.wait)
  console.log("A saved launch with free slots replaced stale capacity and rental waits.", visible())

  const unsafe: KeptTask = { ...pending, workerStart: { ...start, server: "one\nprivate provider diagnostic" } }
  save("task", unsafe)
  updateQuestWait(p, quest())
  assert.match(visible(), /^Checking whether/)
  assert.doesNotMatch(visible(), /private|diagnostic/)
  save("task", { ...pending, after: [1] } as KeptTask)
  taskWaits.set(second.id, check)
  assert.deepEqual(currentWait(p, q), full)
  save("task", pending)
  slowHelp.on = true
  const held: Kept = { ...q, events: [
    { at: at - 2000, what: "again", cause: "answer", n: 2 },
    { at: at - 1000, what: "again", cause: "answer", n: 2 },
  ] }
  assert.ok(stepIsHeld(held, "task", 2))
  assert.deepEqual(currentWait(p, held), full)
  console.log("Owner decisions, dependencies and held tasks retained precedence.")

  let found = false
  const thread = { threadId: "original", projectId: "t3-project", title: start.title, branch: start.branch, status: "running" }
  byAgent.run = async (_, script) => {
    const result = script.includes("thread list") ? (found ? [thread] : [])
      : script.includes("thread show") ? { thread }
      : script.includes("thread configure") ? { instanceId: "codex", model: "gpt-6.3-astra", options: [{ id: "reasoningEffort", value: "medium" }] } : undefined
    assert.ok(result, "Recovery may only inspect the existing thread")
    return { ok: true, out: JSON.stringify(result), err: "" }
  }
  save("task", { ...second, workerStart: { ...start, phase: "lookup" } } as KeptTask)
  await taskStep(q.id, second.id)
  assert.equal(quest().wait?.key, "worker:queue")
  assert.match(visible(), /Returning to the queue/)
  waitsTick()
  assert.match(visible(), /Returning to the queue/)
  taskWaits.clear()
  save("task", { ...first, state: "done" })
  save("task", { ...pending, after: [1] } as KeptTask)
  waitsTick()
  assert.equal(visible(), check.wait)
  const beforeAdoption = quest()
  found = true
  await taskStep(q.id, second.id)
  assert.equal(get("task", second.id)?.run?.thread, thread.threadId)
  assert.equal(get("task", first.id)?.state, "done")
  assert.equal(quest().wait, undefined)
  // Crash after storing the adopted run but before closing the quest wait.
  save("quest", beforeAdoption)
  taskWaits.set(second.id, check)
  waitsTick()
  assert.equal(quest().wait, undefined)
  assert.equal(openWait(quest()).open, false)
  assert.doesNotMatch(visible(), /Checking whether|Returning to the queue|free server/)
  console.log("An empty preflight returned to the queue. Adoption closed the wait.", visible())

  save("settings", { id: "main", rent: { ...defaults, on: false } })
  save("task", second)
  assert.equal(room(server(0), q.id), 0)
  const placement = place(p, q.id, model, undefined, true)
  assert.ok("full" in placement)
  wait(quest(), { wait: placement.full, cause: placement.cause }, second.id)
  assert.equal(quest().wait?.key, "server:full")
  assert.match(visible(), /free server/)
  console.log("With no launch pending and no memory left,", visible())

  // In-flight cliStart() (dispatching) must not stamp worker:checking; non-dispatching workerStart must.
  server(12)
  const { spyOn } = await import("bun:test")
  const t3 = await import("../../src/t3.ts")
  const { agent, isDispatching } = await import("../../src/engine/threads.ts")
  const { recoverWorker } = await import("../../src/engine/worker-start.ts")
  const liveQ: Kept = save("quest", { ...q, id: "q-dispatch", n: 21, state: "planning", leader: undefined, wait: undefined, why: undefined, events: [] } as Kept)
  const key = attemptKey(liveQ)
  const entered = Promise.withResolvers<void>()
  const startedGate = Promise.withResolvers<never>()
  const startSpy = spyOn(t3, "start").mockImplementation(async (_s, _p, opts) => {
    await opts.beforeSubmit?.()
    assert.equal(isDispatching(key), true)
    waitsTick()
    assert.equal(get("quest", liveQ.id)?.wait, undefined, "in-flight dispatching must not stamp worker:checking")
    entered.resolve()
    return startedGate.promise
  })
  const launching = agent(p, "leader", liveQ.id, {
    title: "[Q21][LEADER] Plan", base: "origin/main", branch: "ichor/q21-plan-1",
    message: () => "plan",
  })
  await entered.promise
  startedGate.reject(new t3.WorkerStartUnknown("lost reply"))
  const launchResult = await launching
  startSpy.mockRestore()
  assert.equal(isDispatching(key), false)
  assert.equal("wait" in launchResult && launchResult.wait, checking(s.id).wait)
  waitsTick()
  assert.equal(get("quest", liveQ.id)?.wait?.key, "worker:checking", "non-dispatching workerStart must stamp worker:checking")
  console.log("In-flight dispatching suppressed spurious worker:checking; non-dispatching workerStart stamped it.")

  // Repeated undefined lookups in recoverWorker() must back off (2s -> 5s -> 15s -> 30s -> 60s) and reset on token change.
  const realNow = Date.now
  const realWarn = console.warn
  const warnings: string[] = []
  let fakeNow = 1_700_000_000_000
  let listCalls = 0
  Date.now = () => fakeNow
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
  try {
    const findSpy = spyOn(t3, "findWorkerStart").mockImplementation(async () => { listCalls++; return undefined })
    try {
      const ws = (get("quest", liveQ.id) as Kept).workerStart!
      await recoverWorker(p, get("quest", liveQ.id) as Kept, ws)
      assert.equal(listCalls, 1)
      assert.equal(warnings.length, 1)
      fakeNow += 1_500
      await recoverWorker(p, get("quest", liveQ.id) as Kept, ws)
      assert.equal(listCalls, 1, "must back off during 2s step")
      fakeNow += 500
      await recoverWorker(p, get("quest", liveQ.id) as Kept, ws)
      assert.equal(listCalls, 2, "must retry at 2s")
      assert.equal(warnings.length, 2)
      fakeNow += 4_999
      await recoverWorker(p, get("quest", liveQ.id) as Kept, ws)
      assert.equal(listCalls, 2, "must back off during 5s step")
      fakeNow += 1
      await recoverWorker(p, get("quest", liveQ.id) as Kept, ws)
      assert.equal(listCalls, 3, "must retry at 5s")
      assert.equal(warnings.length, 3)
      // Token change resets backoff immediately.
      const ws2 = { ...ws, token: "new-token" }
      save("quest", { ...get("quest", liveQ.id)!, workerStart: ws2 } as Kept)
      await recoverWorker(p, get("quest", liveQ.id) as Kept, ws2)
      assert.equal(listCalls, 4, "token change must reset backoff")
      // Returning null clears backoff.
      findSpy.mockImplementationOnce(async () => { listCalls++; return null })
      fakeNow += 2_000
      await recoverWorker(p, get("quest", liveQ.id) as Kept, ws2)
      assert.equal(listCalls, 5)
    } finally {
      findSpy.mockRestore()
    }
  } finally {
    Date.now = realNow
    console.warn = realWarn
  }
  console.log("Repeated undefined lookups backed off (2s -> 5s), logged once per step, and reset on token change.")
} finally { rmSync(home, { recursive: true, force: true }) }
