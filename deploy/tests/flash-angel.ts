import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { Project } from "../../src/types.ts"
import { BALANCED, FLASH_ANGEL, sets, changes } from "../../src/model-sets.ts"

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
  const { pinAngelModels } = await import("../../src/angel-model.ts")
  const { setProject } = await import("../../src/orders/project.ts")
  const { answer, postSuggestion } = await import("../../src/suggest.ts")
  const legacy = save("project", { ...p, models: { ...p.models, judge: other } })
  save("project", { ...legacy, id: "archived", archived: now })
  const message = postSuggestion(legacy, "old", 1, {
    kind: "model", tier: "judge", model: p.models.leader, was: other, why: "Old recommendation", key: "old", state: "open",
  })
  pinAngelModels()
  let project = get("project", p.id)!
  assert.equal(project.models.judge, FLASH_ANGEL)
  assert.deepEqual(project.allowed?.judge, [])
  assert.equal(get("project", "archived")?.models.judge, other)
  assert.throws(() => setProject({ id: p.id, models: { judge: other } }), /only DeepSeek Flash/)
  assert.throws(() => answer(message.id, "do"), /only DeepSeek Flash/)
  project = setProject({ id: "archived", archived: false })
  assert.equal(project.models.judge, FLASH_ANGEL)
  save("settings", { id: "main", rent: { ...defaults, on: true } })
  const load = { at: now, online: true, cores: 4, load1: 0, freeGb: 16, totalGb: 16, diskGb: 50 }
  for (const id of ["verified", "disabled", "fast", "unknown", "rented", "beta-gods", "full"]) {
    save("server", { id, on: true, ssh: null, load: id === "full" ? { ...load, freeGb: 0 } : load,
      ...(id === "beta-gods" && { only: "gods" }),
      ...(id === "rented" && { rented: { instance: "rented", state: "awake", made: now, project: p.id, answers: { [FLASH_ANGEL]: now } } }),
    })
  }
  const server = placeFlashAngel(p, "quest")
  assert.ok("id" in server && server.id === "beta-gods")
  const restricted = placeFlashAngel({ ...p, rule: "only", servers: ["verified"] }, "quest")
  assert.ok("id" in restricted && restricted.id === "beta-gods")
  save("server", { id: "beta-gods", only: "gods", on: false, ssh: null, load })
  const unavailable = placeFlashAngel({ ...p, rule: "but", servers: ["verified"] }, "quest")
  assert.ok("wait" in unavailable && unavailable.cause === "room" && !unavailable.owner)
  save("server", { id: "beta-gods", only: "gods", on: true, ssh: null, load: { ...load, freeGb: 0 } })
  save("quest", { id: "quest", project: p.id, n: 1, title: "Review", goal: "Review", state: "judging", round: 1, at: now })
  const outcome = await agent({ ...p, rule: "only", servers: ["full", "unknown"] }, "judge", "quest", {
    title: "Flash verification", base: "origin/main", branch: "verify",
    message: () => { throw Error("No Angel should start when Flash has no room") },
  })
  assert.ok("wait" in outcome && outcome.cause === "room" && !outcome.owner)
  assert.deepEqual(wanting().projects, [])
  console.log("Flash Angels use only beta-gods and wait when disabled or full. No rental requested.")
  const stale = { wanted: other, own: { judge: other }, instead: { judge: other }, fit: [other], avoid: [FLASH_ANGEL] }
  assert.equal(FLASH_ANGEL, "opencode/cliproxy/opencode-go/deepseek-v4.1-flash")
  assert.deepEqual(allowedFor(p, "judge"), [FLASH_ANGEL])
  assert.deepEqual(pick(p, "judge", stale), { model: FLASH_ANGEL })
  assert.ok(sets([{ key: FLASH_ANGEL, maker: "DeepSeek", name: "Flash", levels: [], servers: [{ id: "alpha", can: true }] }])
    .every(s => s.models.judge === FLASH_ANGEL))
  assert.ok(changes(p.models, { judge: other }).find(x => x.tier === "judge")?.same)
  spent(FLASH_ANGEL, "try again in 10 minutes")
  const result = pick(p, "judge", stale)
  assert.ok("wait" in result && result.cause === "limit" && !result.wants && !result.owner)
  assert.deepEqual(pick(p, "party"), { model: other })
  console.log("Only CLI Proxy / OpenCode Go / DeepSeek V4.1 Flash verifies. Stale overrides ignored, rate limits wait, builders unchanged.")
} finally { rmSync(home, { recursive: true, force: true }) }
