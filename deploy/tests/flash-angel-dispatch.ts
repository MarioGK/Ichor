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
  save("server", { ...beta, id: "worker", only: undefined, ssh: "worker" })
  const q = save("quest", { id: "quest", n: 14, project: p.id, title: "Questions", goal: "Review", state: "judging",
    round: 1, at: now, small: true })
  let permission: "enabled" | "disabled" | "unknown" = "disabled"
  let lateRefusal = false
  const calls: string[] = [], starts: string[] = []
  const ok = (out = "") => ({ ok: true, out, err: "" })
  byAgent.run = async (s, script, env) => {
    assert.equal(s.id, beta.id, "A worker must not receive Angel traffic.")
    if (env.INSTANCE) {
      assert.ok(["opencode", "codex"].includes(env.INSTANCE))
      calls.push(permission)
      return ok(permission)
    }
    if (script.includes("git clone")) {
      calls.push("ready")
      if (permission === "unknown") permission = "enabled"
      return ok()
    }
    if (script.includes("thread list")) return ok("[]")
    if (script.includes("thread show")) return ok(JSON.stringify({ thread: { link: "fake-link" } }))
    if (script.includes("thread send")) {
      calls.push("send")
      return ok()
    }
    if (script.includes("thread start")) {
      starts.push(`${env.PROVIDER}/${env.MODEL}`)
      if (lateRefusal) return { ok: false, out: "", err: 'Provider instance "opencode" is disabled for project ed11a714-c74e-4323-b89a-6db228fdb295.' }
      return ok(JSON.stringify({ threadId: "review" }))
    }
    throw Error("Unexpected transport command " + script)
  }
  const run = async () => {
    calls.length = starts.length = 0
    const result = await agent(get("project", p.id)!, "judge", q.id, {
      title: "[Q14][ANGEL R1] Questions", base: "origin/main", branch: "ichor/q14-judge-flash-1",
      message: () => "Review",
    })
    for (const id of serverIds) {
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
  const full = await run()
  assert.ok("wait" in full && /full/.test(full.wait))
  assert.deepEqual(calls, [])
  save("server", beta)

  permission = "unknown"
  const prepared = await run()
  assert.ok("thread" in prepared && prepared.server === beta.id && prepared.model === FLASH_ANGEL)
  assert.deepEqual(calls.slice(0, 3), ["unknown", "ready", "enabled"])
  assert.deepEqual(starts, [FLASH_ANGEL])

  await send(prepared, "Check the updated wish.")
  assert.equal(calls.filter(c => c === "send").length, 1, "Forward follow-ups to the Flash review once.")
  await assert.rejects(send(prepared, "Wrong server", get("server", "worker")!), /cannot continue/)
  save("project", { ...p, models: { ...p.models, judge: other } })
  const configured = await run()
  assert.ok("thread" in configured && configured.model === other && configured.server === beta.id)
  assert.deepEqual(starts, ["codex/gpt-6.3-astra"])
  save("project", p)
  const { setQuestModel } = await import("../../src/engine/orders.ts")
  setQuestModel(q, "judge", other)
  const override = await run()
  assert.ok("thread" in override && override.model === other && override.server === beta.id)
  setQuestModel(q, "judge", null)
  lateRefusal = true
  const refused = await run()
  assert.ok("wait" in refused && /provider access/.test(refused.wait))
  assert.deepEqual(starts, [FLASH_ANGEL])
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
  assert.ok("thread" in fallback && fallback.model === other && fallback.server === beta.id)
  assert.deepEqual(starts, ["codex/gpt-6.3-astra"])
  console.log("Angel dispatch on beta-gods verified Flash by default, a workspace choice, a quest override and a permitted fallback at quota.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
