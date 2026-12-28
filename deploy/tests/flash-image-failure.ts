/** Sanitized thread show and t3_thread_read activity fixtures at the CLI boundary. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"
import { flashImageFailure } from "../../src/flash-image-failure.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"

const error = 'unsupported tool output part type "input_image"; tool messages carry text only'
assert.ok(flashImageFailure({ diagnostic: "OpenCode: " + error + " (400)" }))
assert.ok(flashImageFailure({ diagnostic: "failed", why: error }))
for (const why of ["phone.png", "input_image", error.replace("input_image", "input_audio"), "tool messages carry text only"]) {
  assert.equal(flashImageFailure({ why }), false)
}

const home = mkdtempSync("/tmp/ichor-flash-image-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  // Load the engine through its entry point before part.ts enters the threads/turn cycle.
  await import("../../src/quests.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { save } = await import("../../src/store.ts")
  const { look, retireReview } = await import("../../src/t3.ts")
  const server = save("server", { id: "beta-gods", ssh: "beta.invalid", on: true })
  const run = { server: server.id, thread: "review", link: "t3://trial/review", model: FLASH_ANGEL, started: Date.now() }
  const thread = { threadId: run.thread, status: "failed", link: run.link, runCount: 2,
    latestRunId: "current", updatedAt: "2026-12-26T20:00:00Z" }
  const verdict = { role: "assistant", runId: "old", text: '{"passed":true,"evidence":["old check"]}' }
  const item = { type: "error", runId: "current", text: error }
  async function read(fields: Record<string, unknown>, model = run.model) {
    byAgent.run = async (_, script) => {
      assert.match(script, /thread show/)
      return { ok: true, out: JSON.stringify({ thread, messages: [verdict], ...fields }), err: "" }
    }
    return look({ ...run, model }, true)
  }
  for (const fields of [
    { error },
    { error: "OpenCode: " + "context ".repeat(60) + error },
    { error: { name: "APIError", data: { message: "provider failed", responseBody: JSON.stringify({ error: { message: error } }) } } },
    { error: JSON.stringify({ cause: { error: { message: error } } }) },
    { error: null, items: [item, { ...item, runId: "old", text: "other" }] },
    { activity: [item] },
  ]) {
    const result = await read(fields)
    assert.equal(result.state, "failed")
    assert.equal(result.text, "")
    assert.equal(result.diagnostic, error)
    assert.ok(flashImageFailure(result))
  }
  for (const fields of [
    { messages: [{ role: "user", text: "Reject this example: " + error }] },
    { messages: [{ ...verdict, text: error }] },
    { error: { message: "request failed", request: { instructions: error } } },
    { error: { runId: "old", message: error } },
    { items: [{ ...item, runId: "old" }, { ...item, type: "user_message" }] },
    { items: [{ ...item, runId: undefined }] },
    { items: [item, { ...item, text: "connection reset" }] },
    { error: "cannot open phone.png" },
  ]) {
    const result = await read(fields)
    assert.equal(result.state, "failed")
    assert.equal(flashImageFailure(result), false)
  }
  const done = await read({ thread: { ...thread, status: "completed" }, messages: [{ ...verdict, runId: "current" }], items: [item] })
  assert.equal(done.state, "done")
  assert.equal(done.text, verdict.text)
  assert.equal((await read({ thread: { ...thread, pendingRequestCount: 1, pendingQuestionRequestIds: ["q"] }, error })).state, "asks")
  assert.equal((await read({ thread: { ...thread, status: "running" }, error })).state, "busy")
  assert.equal((await read({ error: "OpenAI rate limit exceeded, resets in 43m44s" }, "codex/gpt-5")).providerLimited, true)
  assert.equal((await read({ items: [item] }, "codex/gpt-5")).diagnostic, undefined)
  const { taskStep } = await import("../../src/engine/part.ts")
  const { get } = await import("../../src/store.ts")
  const { textWork } = await import("../../src/flash-work.ts")
  const models = { god: run.model, leader: run.model, party: run.model, judge: run.model, helper: run.model }
  const p = save("project", { id: "p", name: "Ichor", branch: "main", url: "", servers: [], rule: "any", push: "ask", models })
  const q = save("quest", { id: "q", n: 1, title: "Fix label", goal: "Fix spelling", at: 1, round: 1, project: p.id, state: "working" })
  const worker = save("server", { id: "one", ssh: "worker.invalid", on: true })
  const task = save("task", { id: "t", n: 1, quest: q.id, state: "running", title: "Fix spelling", brief: "Edit the label",
    files: ["src/format.ts"], tries: 1, after: [], run: { ...run, server: worker.id, thread: "builder", branch: "ichor/q1-1-old" } })
  byAgent.run = async (_, script) => {
    assert.match(script, /thread show/)
    return { ok: true, out: JSON.stringify({ thread: { ...thread, threadId: "builder", runCount: 1 },
      error: { message: "private prompt " + error } }), err: "" }
  }
  await taskStep(q.id, task.id)
  const retry = get("task", task.id)!
  assert.equal(retry.state, "waiting")
  assert.match(retry.why!, /Flash.*image/i)
  assert.ok(!JSON.stringify(retry).includes("private prompt"))
  assert.equal(textWork(retry, q), false)
  console.log("A rejected image made the worker retry require image support without saving private details.")
  const { unusable } = await import("../../src/engine/threads.ts")
  const { fresh } = await import("../../src/engine/kept.ts")
  const commit = "a".repeat(40)
  for (const pending of [{ pendingBackgroundTasks: 1 }, { queuedMessageCount: 1 }, { threadId: "other" }]) {
    assert.equal((await read({ thread: { ...thread, activeRunId: null, ...pending }, error })).reviewEnded, false)
  }
  // A restart can supersede a review before the old turn has stopped.
  for (const mode of ["denied", "unknown", "running", "ended", "idle", "other", "queued"]) {
    const calls: string[] = []
    const runId = `current-${mode}`
    byAgent.run = async (_, script, _env, input) => {
      if (script.includes("thread show")) {
        const idle = mode === "idle" || mode === "ended" && calls.includes(`interrupt:${runId}`)
        const status = idle || mode === "queued" ? "completed" : "running"
        calls.push("show")
        return { ok: true, err: "", out: JSON.stringify({ thread: { ...thread, status,
          threadId: mode === "other" ? "other" : run.thread, activeRunId: status === "running" ? runId : null,
          queuedMessageCount: mode === "queued" ? 1 : 0 } }) }
      }
      if (script.includes("t3_thread_interrupt")) {
        calls.push("interrupt:" + JSON.parse(String(input)).runId)
        if (mode === "denied") return { ok: false, out: "@err runtime_mode_escalation_denied mismatch", err: "" }
        if (mode === "unknown") return { ok: false, out: "", err: "connection reset" }
        return { ok: true, out: '@ichor-mcp-ok {"ok":true}', err: "" }
      }
      calls.push(script.includes("thread settle") ? "settle" : "unexpected")
      return { ok: true, out: "", err: "" }
    }
    await retireReview(run)
    console.log("Retiring review", mode, calls.join(" -> "))
    assert.deepEqual(calls, mode === "idle" ? ["show", "settle"] :
      mode === "other" || mode === "queued" ? ["show"] :
      mode === "ended" ? ["show", `interrupt:${runId}`, "show", "settle"] :
      mode === "running" ? ["show", `interrupt:${runId}`, "show"] : ["show", `interrupt:${runId}`])
  }
  for (const activeRunId of [null, "running", undefined]) {
    const failed = await read({ thread: { ...thread, activeRunId }, error })
    const calls: string[] = []
    byAgent.run = async (_, script) => {
      if (script.includes("thread show")) {
        calls.push("show")
        return { ok: true, err: "", out: JSON.stringify({ thread: { ...thread, activeRunId } }) }
      }
      calls.push(script.includes("t3_thread_interrupt") ? "interrupt" : script.includes("thread settle") ? "settle" : "unexpected")
      return { ok: true, out: '@ichor-mcp-ok {"ok":true}', err: "" }
    }
    const image = save("quest", { ...q, id: "image-" + activeRunId, state: "judging", commit, judge: run })
    unusable(image, "judge", run, failed, "No verdict")
    await Bun.sleep(0)
    assert.deepEqual(calls, activeRunId === null ? ["settle"] : activeRunId ? ["show", "interrupt", "show"] : ["show"])
    const next = fresh(image)!
    assert.equal(next.flashFailures?.count, 1)
    assert.equal(next.flashFailures?.images, 1)
    assert.equal(next.judge, undefined)
    assert.equal(next.passed, undefined)
  }
  console.log("A failed Flash review skips interruption only with a confirmed idle thread.")
  // An image rejection and a missing verdict already used two reviews of this commit.
  const review: Kept = { ...q, id: "review-quest", n: 2, state: "judging", commit, judge: run, tries: 2,
    threads: ["image", "empty"], flashFailures: { commit, count: 2, images: 1 } }
  save("quest", review)
  const vanished = await read({ error: "The thread is no longer available." })
  assert.equal(vanished.gone, "agent")
  unusable(review, "judge", run, vanished, "No verdict")
  const stopped = fresh(review)!
  assert.equal(stopped.state, "stuck")
  assert.equal(stopped.flashFailures?.count, 3)
  assert.equal(stopped.flashFailures?.images, 1)
  assert.ok(stopped.flashFailures?.stop)
  assert.equal(stopped.passed, undefined)
  assert.deepEqual(stopped.threads, ["image", "empty", run.thread])
  byAgent.run = async () => ({ ok: false, out: "", err: "connection reset by peer" })
  assert.equal((await look(run, true)).state, "unknown")
  console.log("Flash image rejection preserved for current failed runs only, stale verdict excluded")
} finally {
  rmSync(home, { recursive: true, force: true })
}
