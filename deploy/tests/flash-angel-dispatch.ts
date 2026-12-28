/** Run actual Angel placement and start against an isolated beta and a worker. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-angel-dispatch-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const now = Date.now(), serverIds = ["beta-gods", "worker"]
  const model = FLASH_ANGEL.slice("opencode/".length)
  writeFileSync(home + "/models.json", JSON.stringify({ v: 1, servers: serverIds.map(id => ({
    id, at: now, ok: true, more: 0, providers: [{
      id: "opencode", driver: "opencode", canRun: true, more: 0,
      models: [{ id: model, key: FLASH_ANGEL, name: "Flash", maker: "DeepSeek", levels: [], favorite: false }],
    }, {
      id: "codex", driver: "codex", canRun: true, more: 0,
      models: [{ id: "gpt-6.3-astra", key: "codex/gpt-6.3-astra", name: "Astra", maker: "OpenAI", levels: ["medium"], favorite: false }],
    }],
  })) }))
  await import("../../src/quests.ts")
  const { send } = await import("../../src/t3.ts")
  const { agent } = await import("../../src/engine/threads.ts")
  const { byAgent, crowd, wanting } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { limited, spent } = await import("../../src/models.ts")
  const other = "codex/gpt-6.3-astra:medium"
  const p: Project = {
    id: "isolated", name: "Ichor", url: "https://example.invalid/repo", branch: "main", push: "ask",
    rule: "only", servers: ["worker"], fallback: "auto",
    models: { ...BALANCED, judge: FLASH_ANGEL },
  }
  save("project", p)
  const beta = save("server", { id: "beta-gods", on: true, only: "gods", ssh: "beta-gods",
    load: { at: now, online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 },
  })
  const worker = save("server", { ...beta, id: "worker", only: undefined, ssh: "worker" })
  const rented = save("server", {
    ...worker, id: "a37-rented", ssh: "rented.invalid",
    rented: { instance: "a37-rented", project: p.id, made: now, state: "awake", shop: true,
      answers: { [FLASH_ANGEL]: now, [other]: now } },
  })
  const q = save("quest", { id: "quest", n: 14, project: p.id, title: "Questions", goal: "Review", state: "judging",
    round: 1, at: now, small: true })
  const permissions: Record<string, "enabled" | "disabled" | "unknown"> = { "beta-gods": "disabled", worker: "disabled" }
  let lateRefusal = false
  const calls: string[] = [], starts: string[] = []
  const ok = (out = "") => ({ ok: true, out, err: "" })
  byAgent.run = async (s, script, env) => {
    assert.notEqual(s.id, rented.id, "A rented machine must not receive Angel traffic.")
    if (env.INSTANCE) {
      assert.ok(["opencode", "codex"].includes(env.INSTANCE))
      const perm = permissions[s.id] ?? "disabled"
      calls.push(`${s.id}:${perm}`)
      return ok(perm)
    }
    if (script.includes("git clone")) {
      calls.push(`${s.id}:ready`)
      if (permissions[s.id] === "unknown") permissions[s.id] = "enabled"
      return ok()
    }
    if (script.includes("thread list")) return ok("[]")
    if (script.includes("thread show")) return ok(JSON.stringify({ thread: { link: "fake-link" } }))
    if (script.includes("thread send")) {
      calls.push(`${s.id}:send`)
      return ok()
    }
    if (script.includes("thread start")) {
      starts.push(`${s.id}:${env.PROVIDER}/${env.MODEL}`)
      if (lateRefusal) return { ok: false, out: "", err: 'Provider instance "opencode" is disabled for project ed11a714-c74e-4323-b89a-6db228fdb295.' }
      return ok(JSON.stringify({ threadId: "review-" + s.id }))
    }
    throw Error("Unexpected transport command " + script)
  }
  const run = async () => {
    calls.length = starts.length = 0
    const result = await agent(get("project", p.id)!, "judge", q.id, {
      title: "[Q14][ANGEL R1] Questions", base: "origin/main", branch: "ichor/q14-judge-flash-1",
      message: () => "Review",
    })
    for (const id of [...serverIds, rented.id]) {
      assert.equal(crowd(id).agents, 0, "Reservation leaked on " + id)
      assert.ok(!get("server", id)?.ill?.[p.id])
    }
    assert.deepEqual(wanting().projects, [])
    return result
  }
  const denied = await run()
  assert.ok("wait" in denied && /Enable.*provider/.test(denied.wait))
  assert.deepEqual(starts, [])

  save("server", { ...beta, load: { ...beta.load!, freeGb: 0 } })
  save("server", { ...worker, load: { ...worker.load!, freeGb: 0 } })
  const full = await run()
  assert.ok("wait" in full && /full/.test(full.wait))
  assert.deepEqual(calls, [])
  save("server", beta)
  save("server", worker)

  // Owned worker is preferred over beta-gods when enabled; fallback reaches beta-gods if worker is disabled.
  permissions["beta-gods"] = "unknown"
  const preparedBeta = await run()
  assert.ok("thread" in preparedBeta && preparedBeta.server === beta.id && preparedBeta.model === FLASH_ANGEL)
  assert.deepEqual(calls.slice(0, 4), ["worker:disabled", "beta-gods:unknown", "beta-gods:ready", "beta-gods:enabled"])
  assert.deepEqual(starts, [`${beta.id}:${FLASH_ANGEL}`])

  permissions.worker = "unknown"
  const preparedWorker = await run()
  assert.ok("thread" in preparedWorker && preparedWorker.server === worker.id && preparedWorker.model === FLASH_ANGEL)
  assert.deepEqual(calls.slice(0, 3), ["worker:unknown", "worker:ready", "worker:enabled"])
  assert.deepEqual(starts, [`${worker.id}:${FLASH_ANGEL}`])

  await send(preparedBeta, "Check the updated wish.")
  assert.equal(calls.filter(c => c === "beta-gods:send").length, 1, "Forward follow-ups to the Flash review once.")
  await assert.rejects(send(preparedBeta, "Wrong server", get("server", "worker")!), /cannot continue/)
  await send(preparedWorker, "Follow up on worker.")
  assert.equal(calls.filter(c => c === "worker:send").length, 1)
  await assert.rejects(send(preparedWorker, "Wrong server", get("server", "beta-gods")!), /cannot continue/)

  save("project", { ...p, models: { ...p.models, judge: other } })
  const configured = await run()
  assert.ok("thread" in configured && configured.model === other && configured.server === worker.id)
  assert.deepEqual(starts, [`${worker.id}:codex/gpt-6.3-astra`])
  save("project", p)
  const { setQuestModel } = await import("../../src/engine/orders.ts")
  setQuestModel(q, "judge", other)
  const override = await run()
  assert.ok("thread" in override && override.model === other && override.server === worker.id)
  setQuestModel(q, "judge", null)
  lateRefusal = true
  const refused = await run()
  assert.ok("wait" in refused && /provider access/.test(refused.wait))
  assert.deepEqual(starts, [`${worker.id}:${FLASH_ANGEL}`, `${beta.id}:${FLASH_ANGEL}`])
  const cached = await run()
  assert.ok("wait" in cached)
  assert.deepEqual(starts, [])

  spent(FLASH_ANGEL, "usage limit")
  const limitedReview = await run()
  assert.ok("wait" in limitedReview && limitedReview.cause === "limit" && !limitedReview.owner)
  assert.deepEqual(starts, [])
  assert.equal(limited.size, 1)
  lateRefusal = false
  save("project", { ...p, allowed: { judge: [other] } })
  const fallback = await run()
  assert.ok("thread" in fallback && fallback.model === other && fallback.server === worker.id)
  assert.deepEqual(starts, [`${worker.id}:codex/gpt-6.3-astra`])
  console.log("Angel dispatch verified owned-worker preference, beta-gods fallback, rental exclusion, workspace choice, quest override and quota fallback.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
