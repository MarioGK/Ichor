import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

type Mode = "baseline" | "corrected"
type Result = { completionMs: number; idleMs: number; starts: number; delivered: boolean }

// Each run owns its store, clock, module spies and single engine waiter.
export async function retryWorkload(mode: Mode, seed: number): Promise<Result> {
  const home = mkdtempSync(join(tmpdir(), "ichor-retry-"))
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1" }
    delete env.TS_KEY
    delete env.TS_KEY_FILE
    const child = Bun.spawn([process.execPath, import.meta.path, mode, String(seed)], { env, stdout: "pipe", stderr: "inherit" })
    const output = await new Response(child.stdout).text()
    assert.equal(await child.exited, 0, output)
    return JSON.parse(output.trim().split("\n").at(-1)!)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

async function run(mode: Mode, seed: number): Promise<Result> {
  const { spyOn } = await import("bun:test")
  const { busy, tick, once } = await import("../../src/quests.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const hear = await import("../../src/hear.ts")
  const { get, save } = await import("../../src/store.ts")
  const { record, writeQuest } = await import("../../src/engine/record.ts")
  const ownership = await import("../../src/engine/worker-ownership.ts")
  const servers = await import("../../src/servers.ts")
  const t3 = await import("../../src/t3.ts")
  const model = "codex/gpt-6.3-astra:medium"
  const start = Date.now(), work = 500 + Math.abs(seed % 400)
  let now = start, starts = 0
  Date.now = () => now
  const p = save("project", { id: "p", name: "Retry", url: "https://example.invalid/retry", branch: "main",
    servers: ["worker"], rule: "only", push: "ask", models: { party: model, god: model, leader: model, helper: model, judge: model } })
  save("server", { id: "worker", on: true, ssh: "worker.invalid",
    load: { at: now, online: true, cores: 8, freeGb: 16, totalGb: 32, diskGb: 100, load1: 0 } })
  save("quest", { id: "q", n: 54, project: p.id, title: "Report", goal: "Read the history", state: "working",
    reviewOnly: true, at: now, began: now, clock: { from: now }, round: 1 } as Kept)
  save("task", { id: "t", n: 1, quest: "q", title: "Report", brief: "Read the history", role: "scout",
    state: "waiting", after: [], tries: 0 })
  const task = () => get("task", "t") as KeptTask
  const quest = () => get("quest", "q") as Kept
  busy.add("god p")
  const settled = async () => {
    await Bun.sleep(0)
    assert.deepEqual([...busy].filter(k => /^(quest|task) /.test(k)), [])
    assert.equal(task().stepFails, undefined, task().why)
  }
  const round = () => {
    tick()
    return settled()
  }
  // A read-only report has a real delivery transition without Git or deployment.
  spyOn(servers, "run").mockResolvedValue({ ok: true, out: "history", err: "" })
  spyOn(t3, "start").mockImplementation(async (s, _, x) => {
    assert.ok(x.guard?.())
    await x.beforeSubmit!()
    return { server: s.id, thread: String(++starts), branch: x.branch, started: now, model: x.model, link: "" }
  })
  spyOn(t3, "look").mockImplementation(async r => ({
    state: "done" as const, link: "", runCount: 1,
    text: JSON.stringify({ done: r.thread === "2", summary: r.thread === "1" ? "Incomplete" : "History verified" }),
  }))
  const inspection = spyOn(ownership, "reconcileWriter").mockImplementation(async (_, __, t) => ({
    state: "clear" as const, why: "", evidence: [{ ...t.run!, branch: t.run!.branch!, status: "completed",
      ownership: "Ended task run", runId: "first", active: false, saved: "a".repeat(40) }],
  }))

  await round()
  assert.equal(task().state, "running", JSON.stringify(task()))
  assert.equal(starts, 1)
  now += work
  const ready = now
  // The provider end has already triggered this tick. Only the *next* wait
  // can release the retry. Mask that one signal for the paired baseline.
  const wake = spyOn(hear, "wakeEngine")
  if (mode === "baseline") wake.mockImplementation(() => {})
  const beat = hear.ended(1_500)
  // Hold the same once slot used by startTask past the save. An intervening
  // tick must neither dispatch another writer nor consume the retry wake.
  const release = Promise.withResolvers<void>()
  once("task t", async () => {
    await taskStep("q", "t")
    await release.promise
  }, why => assert.fail(why))
  await Bun.sleep(0)
  assert.equal(task().state, "waiting")
  tick()
  await Bun.sleep(0)
  assert.ok(busy.has("task t"))
  assert.equal(wake.mock.calls.length, 0)
  release.resolve()
  await settled()
  assert.equal(quest().events?.at(-1)?.what, "again")
  assert.equal(starts, 1)
  const signals = wake.mock.calls.length
  assert.ok(signals <= 1)
  const saved = quest()
  for (let i = 0; i < 10; i++) {
    record(quest(), { what: "again", n: 1 })
    writeQuest(quest(), { why: "Waiting" })
  }
  assert.equal(wake.mock.calls.length, signals)
  save("quest", saved)
  wake.mockRestore()
  // Probe the same admission opportunity under a provider deadline. Keep
  // simulated time fixed and restore the original snapshot for the workload.
  const waiting = task()
  save("task", { ...waiting, providerRecovery: { attempts: 1, phase: "waiting", why: "Quota reset",
    thread: waiting.run!.thread, started: waiting.run!.started, retryAt: now + 15_000 } } as KeptTask)
  await taskStep("q", "t")
  assert.equal(starts, 1)
  assert.equal(inspection.mock.calls.length, 0)
  assert.equal(task().state, "waiting")
  save("task", waiting)
  save("quest", saved)
  // Advance the simulated clock by the engine's coalescing delay or full poll.
  const prompt = await Promise.race([beat.then(() => true), Bun.sleep(500).then(() => false)])
  now += (prompt ? 0 : 1_500) + 20
  await round()
  assert.equal(task().state, "running", JSON.stringify(task()))
  assert.deepEqual(inspection.mock.calls.map(call => call[3]), ["inspect", "inspect"])
  assert.equal(starts, 2)
  const idleMs = task().run!.started - ready
  now += work
  const finished = hear.ended(1_500)
  await round()
  assert.equal(task().state, "done")
  assert.ok(await Promise.race([finished.then(() => true), Bun.sleep(500).then(() => false)]))
  now += 20
  await round()
  assert.equal(task().tries, 2)
  assert.ok(quest().report?.text.includes("History verified"))
  return { completionMs: quest().ended! - start, idleMs, starts, delivered: quest().state === "delivered" }
}

if (import.meta.main && (process.argv[2] === "baseline" || process.argv[2] === "corrected")) {
  console.log(JSON.stringify(await run(process.argv[2], Number(process.argv[3]))))
  process.exit(0)
}
