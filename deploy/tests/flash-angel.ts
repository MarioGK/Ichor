import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { Project } from "../../src/types.ts"
import { BALANCED, FLASH_ANGEL, sets, changes, isFlash } from "../../src/model-sets.ts"

const home = mkdtempSync("/tmp/ichor-flash-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const now = Date.now()
  const catalog = (id: string, key: string, canRun = true) => ({
    id, at: now, ok: true, more: 0, providers: [{
      id: "opencode", driver: "opencode", canRun, more: 0,
      models: [{ id: key.slice("opencode/".length), key, name: "Flash", maker: "DeepSeek", levels: [], favorite: false }],
    }, {
      id: "codex", driver: "codex", canRun, more: 0,
      models: [{ id: "gpt-6.3-astra", key: "codex/gpt-6.3-astra", name: "Astra", maker: "OpenAI", levels: ["medium"], favorite: false }],
    }],
  })
  writeFileSync(home + "/models.json", JSON.stringify({ v: 1, servers: [
    catalog("verified", FLASH_ANGEL), catalog("disabled", FLASH_ANGEL, false),
    catalog("fast", FLASH_ANGEL + "-fast"), catalog("rented", FLASH_ANGEL),
    catalog("beta-gods", FLASH_ANGEL), catalog("full", FLASH_ANGEL),
  ] }))
  const { pick, allowedFor, spent } = await import("../../src/models.ts")
  await import("../../src/quests.ts")
  const { agent, placeFlashAngel } = await import("../../src/engine/threads.ts")
  const { get, save } = await import("../../src/store.ts")
  const { wanting } = await import("../../src/servers.ts")
  const { defaults } = await import("../../src/rent-money.ts")
  const other = "codex/gpt-6.3-astra:medium"
  const p: Project = { id: "workspace", name: "Workspace", url: "https://example.invalid/repo", branch: "main", push: "ask",
    rule: "any", servers: [], models: { ...BALANCED, judge: FLASH_ANGEL, party: other }, fallback: "auto", allowed: { judge: [other] } }
  const { defaultAngelModels } = await import("../../src/angel-model.ts")
  const { setProject } = await import("../../src/orders/project.ts")
  const { answer, postSuggestion, prepare } = await import("../../src/suggest.ts")
  const configured = save("project", { ...p, models: { ...p.models, judge: other }, allowed: { judge: [FLASH_ANGEL] } })
  const blank = { ...p, models: { ...p.models, judge: "" } }
  save("project", { ...blank, id: "active" })
  save("project", { ...blank, id: "archived", archived: now })
  defaultAngelModels()
  assert.equal(get("project", p.id)?.models.judge, other)
  assert.deepEqual(get("project", p.id)?.allowed?.judge, [FLASH_ANGEL])
  assert.equal(get("project", "active")?.models.judge, FLASH_ANGEL)
  assert.deepEqual(get("project", "active")?.allowed?.judge, [other])
  assert.equal(get("project", "archived")?.models.judge, "")
  assert.equal(setProject({ id: "archived", archived: false }).models.judge, FLASH_ANGEL)
  assert.equal(setProject({ id: p.id, name: "Renamed" }).models.judge, other)
  assert.equal(setProject({ url: p.url }).models.judge, FLASH_ANGEL)
  assert.equal(setProject({ url: p.url, models: { judge: other } }).models.judge, other)
  const workerOnly = "codex/worker-only"
  assert.throws(() => setProject({ id: p.id, models: { judge: workerOnly } }), /available on beta/)
  assert.throws(() => setProject({ id: p.id, allowed: { judge: [workerOnly] } }), /available on beta/)
  assert.equal(get("project", p.id)?.models.judge, other)
  const edited = setProject({ id: p.id, models: { judge: FLASH_ANGEL }, allowed: { judge: [other] } })
  assert.deepEqual(edited.allowed?.judge, [other])
  const proposal = prepare(edited, { kind: "model", tier: "judge", model: other, why: "Try a different reviewer" })
  assert.ok(proposal)
  const suggestion = postSuggestion(edited, "old", 1, proposal)
  answer(suggestion.id, "do")
  assert.equal(get("project", p.id)?.models.judge, other)
  save("project", p)
  save("settings", { id: "main", rent: { ...defaults, on: true } })
  const load = { at: now, online: true, cores: 4, load1: 0, freeGb: 16, totalGb: 16, diskGb: 50 }
  for (const id of ["verified", "disabled", "fast", "unknown", "rented", "beta-gods", "full"]) {
    save("server", { id, on: true, ssh: null, load: id === "full" ? { ...load, freeGb: 0 } : load,
      ...(id === "beta-gods" && { only: "gods" }),
      ...(id === "rented" && { rented: { instance: "rented", state: "awake", made: now, project: p.id, answers: { [FLASH_ANGEL]: now } } }),
    })
  }
  const server = placeFlashAngel(p, "quest")
  assert.ok("id" in server && server.id === "verified", "An owned worker with room comes before beta")
  const restricted = placeFlashAngel({ ...p, rule: "only", servers: ["verified"] }, "quest")
  assert.ok("id" in restricted && restricted.id === "verified")
  save("server", { id: "beta-gods", only: "gods", on: false, ssh: null, load })
  const closed = save("project", { ...p, rule: "only", servers: ["full"] })
  const unavailable = placeFlashAngel(closed, "quest")
  assert.ok("wait" in unavailable && unavailable.cause === "room" && !unavailable.owner)
  save("server", { id: "beta-gods", only: "gods", on: true, ssh: null, load: { ...load, freeGb: 0 } })
  const quest = save("quest", { id: "quest", project: p.id, n: 1, title: "Review", goal: "Review", state: "judging", round: 1, at: now })
  const { setQuestModel } = await import("../../src/engine/orders.ts")
  assert.throws(() => setQuestModel(quest, "judge", workerOnly), /available on beta/)
  const outcome = await agent({ ...p, rule: "only", servers: ["full", "unknown"] }, "judge", "quest", {
    title: "Flash verification", base: "origin/main", branch: "verify",
    message: () => { throw Error("No Angel should start when Flash has no room") },
  })
  save("project", p)
  assert.ok("wait" in outcome && outcome.cause === "room" && !outcome.owner)
  assert.deepEqual(wanting().projects, [])
  console.log("Flash Angels take an owned worker first, then beta, and wait when all are disabled or full. No rental requested.")
  assert.equal(FLASH_ANGEL, "opencode/cliproxy/opencode-go/deepseek-v4.1-flash")
  assert.ok(isFlash(FLASH_ANGEL + ":low") && isFlash("opencode/opencode-go/deepseek-v4.1-flash"))
  assert.ok(!isFlash(other) && !isFlash(FLASH_ANGEL + "-fast"))
  assert.deepEqual(allowedFor(p, "judge"), [FLASH_ANGEL, other])
  assert.deepEqual(pick(p, "judge"), { model: FLASH_ANGEL })
  assert.deepEqual(pick(p, "judge", { own: { judge: other } }), { model: other })
  for (const preset of sets([{ key: FLASH_ANGEL, maker: "DeepSeek", name: "Flash", levels: [], servers: [{ id: "alpha", can: true }] }])) {
    assert.equal(preset.models.judge, preset.id === "saving" ? undefined : FLASH_ANGEL)
    assert.ok(changes(configured.models, preset).find(x => x.tier === "judge")?.same)
  }
  assert.equal(changes(p.models, { judge: other }).find(x => x.tier === "judge")?.to, other)
  spent(FLASH_ANGEL, "try again in 10 minutes")
  assert.deepEqual(pick(p, "judge"), { model: other })
  const result = pick({ ...p, allowed: {} }, "judge")
  assert.ok("wait" in result && result.cause === "limit" && !result.wants && !result.owner)
  assert.deepEqual(pick(p, "party"), { model: other })
  console.log("Flash is the default. Saved and quest Angel choices work. Only approved alternatives can take over.")
} finally { rmSync(home, { recursive: true, force: true }) }
