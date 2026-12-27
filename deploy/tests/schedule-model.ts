/** Exercise the real start and recovery commands without contacting T3 or a provider. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { API_FLASH, FLASH_ANGEL, OPEN_CODE_FLASH } from "../../src/model-list.ts"
import { BALANCED } from "../../src/model-sets.ts"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-schedule-model-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const now = Date.now()
  const flash = FLASH_ANGEL + ":high"
  const routes = [FLASH_ANGEL, API_FLASH, OPEN_CODE_FLASH]
  writeFileSync(home + "/models.json", JSON.stringify({ v: 1, servers: ["beta-gods", "worker"].map(id => ({
    id, at: now, ok: true, more: 0, providers: [{
      id: "opencode", driver: "opencode", canRun: true, more: 0,
      models: routes.map(key => ({ key, id: key.slice(9), name: "Flash", maker: "DeepSeek",
        levels: ["low", "high"], optionId: "variant", favorite: false })),
    }],
  })) }))
  await import("../../src/quests.ts")
  const { save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { start, findRoutineLaunch, WorkerStartUnknown, WorkerStartRefused, SendCancelled } = await import("../../src/t3.ts")
  const { spent, clearLimits, pick } = await import("../../src/models.ts")
  const { overloaded } = await import("../../src/model-capacity.ts")
  const p: Project = {
    id: "isolated", name: "Ichor", url: "https://example.invalid/repo", branch: "main", push: "ask",
    rule: "only", servers: ["worker"], fallback: "auto", models: { ...BALANCED },
  }
  const beta = save("server", { id: "beta-gods", ssh: "beta-gods", only: "gods", on: true })
  const worker = save("server", { id: "worker", ssh: "worker.invalid", on: true })
  // Exercise the existing launch path before importing the new routine helpers.
  byAgent.run = async () => assert.fail("A saved routine contacted a worker excluded by the workspace")
  await assert.rejects(start(worker, { ...p, servers: [] }, {
    exactRoutine: true, title: "[CARE] Nightly 42", message: "Tidy stale notes.", model: flash,
    base: "origin/main", branch: "ichor/nightly-42",
  }), WorkerStartRefused)

  const { scheduleModel, pickScheduleModel } = await import("../../src/schedule-model.ts")
  assert.equal(scheduleModel(undefined, flash), flash)
  assert.equal(scheduleModel(null, flash), undefined)
  for (const route of routes) assert.equal(scheduleModel(route), route)
  assert.equal(scheduleModel(flash), flash)
  for (const bad of ["", 1, {}, "flash", flash + ":low", "codex/opencode-go/deepseek-v4.1-flash",
    "deepseek/deepseek-chat", "opencode/paid/deepseek-v4.1-flash", FLASH_ANGEL + ":max", "codex/unlisted"])
    assert.throws(() => scheduleModel(bad, flash))
  const choose = () => pickScheduleModel(p, "god", flash, m => m === flash)
  assert.deepEqual(choose(), { model: flash })
  assert.deepEqual(pickScheduleModel({ ...p, models: { ...p.models, god: "codex/other" } }, "god", flash, () => true), { model: flash })
  assert.deepEqual(pick(p, "god"), { model: BALANCED.god })
  assert.ok("wait" in pickScheduleModel(p, "god", flash, () => false))
  assert.ok("wait" in pickScheduleModel({ ...p, servers: [] }, "helper", flash, () => true))
  assert.ok("wait" in pickScheduleModel(p, "helper", "deepseek/deepseek-chat", () => true))
  for (const reason of ["limit", "room"]) {
    if (reason === "limit") spent(FLASH_ANGEL)
    else overloaded(FLASH_ANGEL)
    const wait = choose()
    assert.ok("wait" in wait && wait.cause === reason && !wait.owner && !wait.wants)
    assert.deepEqual(pick({ ...p, models: { ...p.models, god: flash }, allowed: { god: [BALANCED.god] } }, "god"), { model: BALANCED.god })
    clearLimits()
  }
  console.log("Exact account and effort preserved across changed defaults, quota and overload. Ordinary fallback unchanged.")

  for (const s of [beta, worker]) {
    const launch = { server: s.id, title: (s === beta ? "[GOD] " : "[CARE] ") + "Nightly 42", branch: "ichor/nightly-42", model: flash }
    const events: string[] = []
    const x = { ...launch, exactRoutine: true, message: "Tidy stale notes.", base: "origin/main",
      beforeSubmit: async () => { events.push("persist") } }
    const row = { title: x.title, threadId: "nightly", projectId: "uuid", status: "running" }
    const identity = { instanceId: "opencode", model: FLASH_ANGEL.slice(9), options: [{ id: "variant", value: "high" }] }
    let config: unknown = identity
    let permission = "enabled", branch = x.branch, visible = false, lost = false
    const ok = (data: unknown) => ({ ok: true, out: JSON.stringify(data), err: "" })
    byAgent.run = async (server, script, env, input) => {
      assert.equal(server.id, s.id)
      if (script.includes("git clone")) return ok({})
      if (env.INSTANCE) {
        assert.equal(env.INSTANCE, "opencode")
        return { ok: true, out: permission, err: "" }
      }
      if (script.includes("thread list")) return ok(visible ? [row] : [])
      if (script.includes("thread show")) return ok({ thread: { ...row, branch, link: "fake-link" } })
      if (script.includes("thread configure") && !script.includes("--model")) return ok(config)
      if (script.includes("thread start")) {
        events.push("start")
        assert.match(script, /--provider "\$PROVIDER" --model "\$MODEL" "\$@"/)
        assert.match(script, /--option "\$OPT_ID=\$OPT_VAL"/)
        assert.equal(env.BRANCH, lost ? "ichor/unknown" : launch.branch)
        assert.equal(env.TITLE, lost ? "[GOD] Unknown" : launch.title)
        assert.equal(env.PROVIDER, "opencode")
        assert.equal(env.MODEL, "cliproxy/opencode-go/deepseek-v4.1-flash")
        assert.equal(env.OPT_ID, "variant")
        assert.equal(env.OPT_VAL, "high")
        assert.match(input, /Tidy stale notes/)
        visible = !lost
        return lost || s === beta ? { ok: false, out: "", err: "connection reset", lost: true } : ok(row)
      }
      throw Error("Unexpected command " + script)
    }
    const lookup = () => findRoutineLaunch(s, p, launch)
    assert.equal(await lookup(), null)
    await assert.rejects(start(s, p, { ...x, guard: () => false }), SendCancelled)
    await assert.rejects(start(s, p, { ...x, model: FLASH_ANGEL + ":max" }), WorkerStartRefused)
    for (permission of ["unknown", "disabled"]) await assert.rejects(start(s, p, x), WorkerStartRefused)
    permission = "enabled"
    for (const block of [spent, overloaded]) {
      block(FLASH_ANGEL)
      await assert.rejects(start(s, p, x), WorkerStartRefused)
      clearLimits()
    }
    assert.deepEqual(events, [])
    const pending = start(s, p, x)
    await assert.rejects(start(s, p, x), WorkerStartUnknown)
    assert.equal((await pending).model, flash)
    assert.equal((await lookup())?.thread, row.threadId)
    assert.equal((await start(s, p, x)).thread, row.threadId)
    assert.deepEqual(events, ["persist", "start"])
    for (config of [{ ...identity, model: API_FLASH.slice(9) }, { ...identity, instanceId: "other" },
      { ...identity, options: [] }, { ...identity, options: [{ id: "variant", value: "low" }] }]) {
      assert.equal(await lookup(), undefined)
      await assert.rejects(start(s, p, x), WorkerStartUnknown)
    }
    config = identity
    branch = "unrelated"
    assert.equal(await lookup(), undefined)
    assert.deepEqual(events, ["persist", "start"])
    console.log(s.id, flash, events, "recovered once and rejected mismatched account, provider, effort and branch")
    if (s === beta) {
      events.length = 0
      visible = false
      lost = true
      await assert.rejects(start(s, p, { ...x, branch: "ichor/unknown", title: "[GOD] Unknown" }), WorkerStartUnknown)
      assert.deepEqual(events, ["persist", "start"])
    }
  }
  assert.deepEqual(p.models, BALANCED)
} finally {
  rmSync(home, { recursive: true, force: true })
}
