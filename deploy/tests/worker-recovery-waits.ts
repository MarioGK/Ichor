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
} finally { rmSync(home, { recursive: true, force: true }) }
