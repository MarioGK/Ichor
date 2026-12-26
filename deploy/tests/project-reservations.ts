/** Two workspaces share a worker and a display number, but never a sibling count. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-project-reservations-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { agent } = await import("../../src/engine/threads.ts")
  const { byAgent, crowd, reserve } = await import("../../src/servers.ts")
  const { get, remove, save } = await import("../../src/store.ts")
  const { start } = await import("../../src/t3.ts")
  const worker = save("server", { id: "worker", on: true, ssh: "fake.invalid",
    load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 16, diskGb: 50 } })
  const model = "codex/gpt-6.3-astra:medium"
  const project = (id: string) => save("project", {
    id, name: id, url: "https://example.invalid/" + id, branch: "main", rule: "only", servers: [worker.id],
    push: "ask", models: { god: model, leader: model, party: model, helper: model, judge: model },
  })
  const quest = (project: string): Quest => ({ id: "stored-" + project, project, n: 1, at: Date.now(),
    title: "Example", goal: "Example", state: "planning", round: 1 })
  const a = project("alpha"), b = project("bravo")
  const options = { title: "[Q1][LEADER] Example", base: "origin/main", branch: "ichor/q1", model, message: "Plan" }
  for (const [first, second] of [[a, b], [b, a]] as const) {
    const one = save("quest", quest(first.id)), two = save("quest", quest(second.id))
    const check = (agents: number, left: number, right: number) => {
      for (const [q, siblings] of [[one, left], [two, right]] as const)
        assert.deepEqual(crowd(worker.id, q.id), { agents, siblings, fresh: agents, memoryPending: agents })
    }
    const releaseOne = reserve(worker.id, one.id), releaseTwo = reserve(worker.id, two.id)
    check(2, 1, 1)
    releaseOne()
    releaseOne()
    check(1, 0, 1)
    releaseTwo()
    check(0, 0, 0)

    const ready = Promise.withResolvers<void>()
    const ok = (out = "") => ({ ok: true, out, err: "" })
    byAgent.run = async (_, script, env) => {
      if (script.includes("git clone")) {
        if (env.ID === first.id) return { ok: false, out: "", err: "fixture refusal" }
        await ready.promise
        return ok()
      }
      if (script.includes("thread list")) return ok("[]")
      if (script.includes("thread start")) return ok(JSON.stringify({ threadId: "started-" + env.ID }))
      if (script.includes("thread show")) return ok(JSON.stringify({ thread: { link: "fixture" } }))
      throw Error("Unexpected command " + script)
    }
    const prompt = { ...options, message: () => options.message }
    const before = structuredClone(two)
    assert.ok("wait" in await agent(first, "leader", two.id, prompt))
    await assert.rejects(start(worker, first, { ...options, questId: two.id }), /missing from this workspace/)
    assert.deepEqual(get("quest", two.id), before)
    check(0, 0, 0)

    const prepared = Promise.withResolvers<string>()
    const running = agent(second, "leader", two.id, { ...prompt, extra: () => prepared.promise })
    check(1, 0, 1)
    const failed = start(worker, first, { ...options, questId: one.id })
    check(2, 1, 1)
    prepared.resolve("")
    await assert.rejects(failed, /fixture refusal/)
    check(1, 0, 1)
    // A quest-looking title alone must never associate the start with either Q1.
    const unrelated = start(worker, first, options)
    check(2, 0, 1)
    await assert.rejects(unrelated, /fixture refusal/)
    check(1, 0, 1)
    ready.resolve()
    const result = await running
    assert.ok("thread" in result && result.thread === "started-" + second.id)
    check(0, 0, 0)
    console.log(first.id, "failed independently while", second.id, "started", result.thread)
    remove("quest", one.id)
    remove("quest", two.id)
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
