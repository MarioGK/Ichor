/** Compare the page orders with persisted recovery and the worker calls made by taskStep. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { mock } from "bun:test"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Run } from "../../src/types.ts"

type Preview = { kept: string[]; repeat: string[]; protected: string[]; extraUsd: number | null; confirmation: string }

const home = mkdtempSync("/tmp/ichor-retry-preview-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { db, get, save, all } = await import("../../src/store.ts")
  assert(!db)
  const { byAgent } = await import("../../src/servers.ts")
  const commands: string[] = []
  byAgent.run = async (_, script) => {
    commands.push(script)
    throw Error("Unexpected remote command")
  }
  await import("../../src/quests.ts")
  const threads = await import("../../src/engine/threads.ts")
  const model = "codex/test"
  const run = (thread: string): Run => ({ thread, model, server: "local", link: "", started: 1 })
  const launches: { id: string; edits?: KeptTask["parked"] }[] = []
  mock.module("../../src/engine/threads.ts", () => ({
    ...threads,
    decisionFor: () => ({ model }),
    agent: async (...[, , , x]: Parameters<typeof threads.agent>) => {
      assert.ok(x.task)
      assert.ok("branch" in x, "Expected a builder launch, not an Angel review")
      launches.push({ id: x.task.id, edits: structuredClone(x.task.parked) })
      return { ...run("retry-" + x.task.id), branch: x.branch }
    },
  }))
  const { taskStep } = await import("../../src/engine/part.ts")
  const { orders } = await import("../../src/orders/quest.ts")
  const { reserveRepair, finishRepair, repairHistory, repairExhausted } = await import("../../src/repair-ledger.ts")
  const incident = { key: "transport", cause: "connection reset", evidence: "ECONNRESET", action: "retry" }
  const owner = { id: "owner", session: "session", owner: true }
  save("user", { id: owner.id, name: "Mira", email: "mira@example.invalid", at: 1, role: "owner" })
  const p = save("project", { id: "atlas", name: "Atlas", url: "https://example.invalid/atlas", branch: "main",
    rule: "any", servers: [], push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const quest = (n: number, patch: Partial<Kept>) => save("quest", {
    id: "atlas-" + n, n, title: "Map " + n, goal: "Draw roads", project: p.id, state: "stuck",
    at: 1, began: 2, starts: 2, round: 1, events: [{ what: "posted", at: 1 }], ...patch,
  } as Kept) as Kept
  const current = (q: Kept) => get("quest", q.id) as Kept
  const tasks = (q: Kept) => all("task").filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
  const receipts = (q: Kept) => current(q).events?.flatMap(e => e.decision ? [[e.decision.action, e.decision.actor.id]] : [])
  const snapshot = (q: Kept) => structuredClone({
    quest: current(q), tasks: tasks(q), launches, commands, repairs: repairHistory(current(q), incident),
  })
  function report(stage: string, q: Kept) {
    const rows = tasks(q).map(t => [t.id, t.title, t.state, t.tries, t.run?.thread, t.after])
    const dispatches = launches.filter(x => tasks(q).some(t => t.id === x.id)).map(x => x.id)
    console.log(stage, q.id, current(q).state, JSON.stringify({ count: rows.length, rows, receipts: receipts(q),
      dispatchCount: dispatches.length, dispatches, attempts: repairHistory(current(q), incident).length }))
  }
  let next = 0
  async function preview(q: Kept) {
    const before = snapshot(q)
    const ticket = "preview-" + ++next
    const { retryPreview } = await orders["quest.retryPreview"]({ id: q.id, what: "again", ticket }, owner)
    assert.equal(retryPreview.ticket, ticket)
    const result: Preview = JSON.parse(retryPreview.output)
    for (const lines of [result.kept, result.repeat, result.protected])
      assert.ok(Array.isArray(lines) && lines.every(line => typeof line === "string"))
    assert.ok(result.confirmation.trim())
    assert.deepEqual(snapshot(q), before, "reading the preview changed recovery")
    console.log("preview", q.id, JSON.stringify({ ...result, confirmation: undefined }))
    report("preview state", q)
    return result
  }
  const confirm = async (q: Kept, { confirmation }: Preview) =>
    orders.quest({ id: q.id, what: "again", confirmation }, owner)

  const q = quest(1, { questions: [{ id: "route", n: 1, task: 3, who: "task", thread: "ongoing", server: "local",
    at: 3, parts: [{ text: "Which route?", choices: ["East", "West"] }], kind: "asked", about: "other", state: "open" }] })
  const task = (n: number, title: string, patch: Partial<KeptTask>) => save("task", {
    id: q.id + "-" + n, quest: q.id, n, title, brief: title, after: [], tries: 1, ...patch,
  } as KeptTask) as KeptTask
  const done = task(1, "Survey", { state: "done", commit: "a".repeat(40), result: "Roads mapped", summary: "Saved map" })
  const failed = task(2, "Contours", { state: "stuck", tries: 2, after: [1], why: "Connection reset",
    parked: { branch: "ichor/saved", thread: "previous", snapshot: "b".repeat(40) } })
  const active = task(3, "Bridges", { state: "running", run: run("ongoing") })
  const blocked = task(4, "Legend", { state: "waiting", tries: 0, after: [2] })
  const before = snapshot(q)
  report("before", q)
  await preview(q) // Cancel by dismissing without sending the quest order.
  await Bun.sleep(0)
  assert.deepEqual(snapshot(q), before)
  assert.equal(launches.length, 0)
  const shown = await preview(q)
  assert.equal(shown.extraUsd, null)
  assert.match(shown.kept.join(" "), /Survey/i)
  assert.match(shown.kept.join(" "), /Contours.*saved edits/i)
  assert.match(shown.repeat.join(" "), /Contours/i)
  assert.match(shown.protected.join(" "), /Legend.*wait.*Task 2/i)
  assert.doesNotMatch(shown.repeat.join(" "), /Survey|Bridges|Legend/i)
  assert.match(shown.protected.join(" "), /Bridges.*worker/i)
  assert.match(shown.protected.join(" "), /question 1/i)
  await confirm(q, shown)
  assert.equal(current(q).state, "working")
  assert.deepEqual(receipts(q), [["again", owner.id]])
  assert.deepEqual(current(q).events?.[0], before.quest.events?.[0])
  assert.equal(get("task", failed.id)?.state, "waiting")
  assert.equal(get("task", failed.id)?.tries, 0)
  assert.deepEqual((get("task", failed.id) as KeptTask).parked, failed.parked)
  for (const t of tasks(q)) if (t.state !== "running") await taskStep(q.id, t.id)
  report("after", q)
  const predicted = shown.repeat.map(line => before.tasks.find(t => line.startsWith("Task " + t.n + " "))?.id)
  assert.deepEqual(launches.map(x => x.id), predicted)
  assert.deepEqual(launches, [{ id: failed.id, edits: failed.parked }])
  assert.equal(get("task", failed.id)?.run?.thread, "retry-" + failed.id)
  assert.equal(get("task", failed.id)?.tries, 1)
  assert.deepEqual(tasks(q).map(t => t.id), before.tasks.map(t => t.id))
  for (const t of [done, active]) assert.deepEqual(get("task", t.id), before.tasks.find(x => x.id === t.id))
  assert.equal(get("task", blocked.id)?.state, "waiting")
  assert.deepEqual(get("task", blocked.id)?.after, [failed.n])
  assert.equal(get("task", blocked.id)?.tries, 0)
  assert.deepEqual(current(q).questions, before.quest.questions)
  await assert.rejects(confirm(q, shown))
  assert.deepEqual(receipts(q), [["again", owner.id]])

  const changed = quest(2, {})
  const stale = await preview(changed)
  save("quest", { ...changed, state: "stopped" })
  const stopped = snapshot(changed)
  await assert.rejects(confirm(changed, stale), /changed/i)
  assert.deepEqual(snapshot(changed), stopped)

  const held = quest(3, { voiceHold: { state: "planning", unknown: "pending" } })
  const protectedRetry = await preview(held)
  assert.match(protectedRetry.kept.join(" "), /recording/i)
  assert.match(protectedRetry.repeat.join(" "), /wait.*voice/i)
  await confirm(held, protectedRetry)
  assert.equal(current(held).state, "stuck")
  assert.deepEqual(current(held).voiceHold, held.voiceHold)
  assert.deepEqual(receipts(held), [])
  report("protected", held)

  const pushed = quest(4, { pushed: 4, commit: "c".repeat(40) })
  const delivery = await preview(pushed)
  assert.equal(delivery.extraUsd, 0)
  assert.match(delivery.kept.join(" "), /push|commit|repository|release/i)
  assert.match(delivery.repeat.join(" "), /delivery.*complete/i)
  await confirm(pushed, delivery)
  assert.equal(current(pushed).state, "delivered")
  assert.equal(current(pushed).commit, pushed.commit)
  assert.equal(current(pushed).pushed, pushed.pushed)
  assert.deepEqual(receipts(pushed), [["again", owner.id]])
  report("after", pushed)

  const limited = quest(5, {})
  for (let n = 1; n <= 3; n++) {
    await preview(limited)
    assert.equal(reserveRepair(current(limited), incident, String(n)), true)
    finishRepair(current(limited), incident, String(n), "sent")
  }
  await preview(limited)
  assert.equal(repairHistory(current(limited), incident).length, 3)
  assert.equal(repairExhausted(current(limited), incident), true)
  assert.equal(reserveRepair(current(limited), incident, "fourth"), false)
  assert.equal(launches.length, 1)
  assert.deepEqual(commands, [])
} finally {
  rmSync(home, { recursive: true, force: true })
}
