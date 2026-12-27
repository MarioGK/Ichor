/** A failed sibling or a timed-out replan must not lose an in-flight writer. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Question, Run } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-worker-retry-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { act, add, reopenQuest } = await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { attemptKey } = await import("../../src/engine/worker-start.ts")
  const { planning } = await import("../../src/engine/planning.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const model = "codex/test"
  const p = save("project", { id: "p", name: "Retry", url: "https://example.invalid/test", branch: "main", servers: [], rule: "any",
    push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const s = save("server", { id: "one", ssh: "one.invalid", on: true })
  const run = (thread: string): Run => ({ server: s.id, thread, model: "codex/test", branch: "ichor/q1-1-12345", link: "", started: 1 })
  const quest = (id: string): Kept => ({ id, n: 1, title: "Retry", goal: "Work", state: "stuck", project: p.id, round: 2, starts: 3, at: 1, began: 1 })
  const task = (q: Kept, n: number): KeptTask => ({ id: q.id + "-" + n, quest: q.id, n, title: "Part", brief: "Write", after: [], tries: 1, state: "stuck" })
  const current = (q: Kept) => get("quest", q.id) as Kept
  const part = (t: KeptTask) => get("task", t.id) as KeptTask
  const launches: string[] = []
  let branch = ""
  byAgent.run = async (_, script, env) => {
    const ok = (data: unknown) => ({ ok: true, out: JSON.stringify(data), err: "" })
    const row = { title: "Pending", threadId: "original", status: "running", projectId: "checkout" }
    if (script.includes("thread list")) return ok([row])
    if (script.includes("thread show") && env.ID === "returned") return ok({
      thread: { ...row, threadId: "returned", status: "completed" },
      messages: [{ role: "assistant", text: JSON.stringify({ done: true, summary: "Saved result" }) }],
    })
    if (script.includes("thread show")) return ok({ thread: { ...row, branch } })
    if (script.includes("thread configure")) return ok({ instanceId: "codex", model: "test" })
    launches.push(script)
    throw Error("Unexpected worker command")
  }
  for (const action of ["again", "add"] as const) {
    const q = quest("leader-" + action)
    const previous = task(q, 1)
    save("task", previous)
    branch = "ichor/q1-plan-4"
    const workerStart = { title: "Pending", branch, key: attemptKey(q), token: "leader", server: s.id, model: "codex/test", base: "origin/ichor/q1", had: 0 }
    save("quest", { ...q, workerStart, replanned: "Complete unfinished tasks" } as Kept)
    if (action === "again") act(q, "again")
    else add(q, "Keep the first edit")
    const now = current(q)
    assert.equal(now.state, "planning", "a pending replan must be reconciled before starting old tasks")
    assert.equal(attemptKey(now), workerStart.key)
    assert.equal(now.replanned, "Complete unfinished tasks")
    assert.deepEqual(part(previous), previous)
    if (action === "again") {
      await planning(p, now)
      assert.equal(current(q).leader?.thread, "original")
      assert.equal(current(q).workerStart, undefined)
      assert.equal(current(q).starts, 4)
    } else assert.deepEqual(now.words, ["Keep the first edit"])
  }
  console.log("Try again and added words kept the pending replan. The original Leader was adopted once.")
  for (const action of ["again", "add", "repair"] as const) {
    const q = quest("builder-" + action)
    const failed = task(q, 1)
    const running: KeptTask = { ...task(q, 2), state: "running", run: run("working") }
    const check: KeptTask = { ...task(q, 3), state: "running", run: { ...run("written"), ended: 2 }, commit: "saved", check: run("checking") }
    const returned: KeptTask = { ...task(q, 5), state: "running", role: "scout", run: run("returned") }
    const pending: KeptTask = { ...task(q, 4), state: "waiting", parked: { thread: "old", branch: "saved" } }
    branch = "ichor/q1-4-ab123"
    pending.workerStart = { title: "Pending", branch, key: attemptKey(q, pending), token: "builder", server: s.id, model: "codex/test", base: "origin/parked", had: 0, phase: "submit" }
    for (const t of [failed, running, check, pending, returned]) save("task", t)
    const questions = [{ thread: "working", state: "open" }, { thread: "checking", state: "answered", sent: false }, { thread: "gone", state: "open" }] as Question[]
    save("quest", { ...q, questions })
    if (action === "again") act(q, "again")
    else if (action === "add") add(q, "Keep the first edit")
    else reopenQuest(p, q, { parkStuck: true, cause: "error", repairText: "Try the repair" })
    assert.equal(part(failed).state, "waiting")
    assert.equal(part(failed).tries, 0)
    assert.deepEqual(part(running), running)
    assert.deepEqual(part(check), check)
    assert.deepEqual(part(pending), pending)
    assert.equal(attemptKey(current(q), part(pending)), pending.workerStart.key)
    assert.equal(current(q).questions?.[0]?.state, "open")
    assert.equal(current(q).questions?.[1]?.sent, false)
    assert.equal(current(q).questions?.[2]?.state, "closed")
    if (action === "again") {
      await taskStep(q.id, pending.id)
      assert.equal(part(pending).run?.thread, "original")
      assert.equal(part(pending).tries, 2)
      assert.equal(part(pending).workerStart, undefined)
      await taskStep(q.id, returned.id)
      assert.equal(part(returned).state, "done")
      assert.equal(part(returned).summary, "Saved result")
      assert.equal(part(returned).tries, 1)
    }
  }
  assert.equal(launches.length, 0, "no stops, new starts, or duplicate pickup")
  console.log("Retry, repair and added words kept the running builder, check, questions and pending launch. No stops or duplicate starts.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
