/** A stale catalog can contain many OpenCode models and three routes for Flash. */
import { deepStrictEqual, equal, throws } from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { modelChoices, GLM_53_FAST, OPEN_CODE_GLM } from "../../src/model-list.ts"
import { API_FLASH, FLASH_ANGEL, OPEN_CODE_FLASH } from "../../src/model-sets.ts"

const home = mkdtempSync("/tmp/ichor-opencode-routes-")
try {
  process.env.ICHOR_HOME = home
  process.env.ICHOR_TEST = "1"
  process.env.TS_KEY = ""
  const excluded = [
    "codex/opencode-go/glm-5.3-fast", "codex/opencode-go/deepseek-v4.1-flash", "codex/opencode-go/kimi-k3.2-flash",
    "opencode/cliproxy/gpt-6.3-astra", "opencode/opencode-go/glm-5.4", "opencode/zai-coding-plan/glm-5.3",
    "opencode/deepseek/deepseek-v4.1-flash", "opencode/cliproxy/opencode-go/deepseek-v4.1-flash-other",
  ]
  const routes = [OPEN_CODE_FLASH, API_FLASH, FLASH_ANGEL]
  const cached = [...excluded, ...routes, GLM_53_FAST, OPEN_CODE_GLM].map(key => ({
    key, id: key.slice(key.indexOf("/") + 1), name: key, maker: key === OPEN_CODE_GLM || key === GLM_53_FAST ? "Z.ai" : "DeepSeek", favorite: true, levels: ["high"],
  }))
  writeFileSync(home + "/models.json", JSON.stringify({ v: 1, servers: [{
    id: "delta", at: Date.now(), ok: true, more: 20,
    providers: ["opencode", "codex"].map(id => ({
      id, driver: id, canRun: true, more: 20, models: cached.filter(m => m.key.startsWith(id + "/")),
    })),
  }] }))
  const { canRun, setStar } = await import("../../src/catalog.ts")
  const { model } = await import("../../src/asked.ts")
  const { allowModel, setTeach } = await import("../../src/taught.ts")
  const { modelsFor } = await import("../../src/model-view.ts")
  const choices = modelsFor({ id: "owner", owner: true })!.models.map(m => m.key).sort()
  deepStrictEqual(choices, [FLASH_ANGEL, GLM_53_FAST, OPEN_CODE_GLM])
  for (const candidate of excluded) {
    equal(canRun("delta", candidate), false)
    throws(() => model(candidate + ":high"), /Z.ai Coding Plan/)
    throws(() => allowModel({ model: candidate }), /Z.ai Coding Plan/)
    throws(() => setTeach({ rules: [{ id: "bad", model: candidate, for: "work", name: "Old", examples: [] }] }), /Z.ai Coding Plan/)
    throws(() => setStar(candidate, true), /Z.ai Coding Plan/)
  }
  for (const candidate of [...routes, GLM_53_FAST, OPEN_CODE_GLM, "codex/gpt-6.3-astra", "custom/other", "openrouter/deepseek/deepseek-v4.1-flash"]) {
    equal(model(candidate + ":high"), candidate + ":high")
    equal(canRun("delta", candidate), true)
  }
  const available = (key: string, can = true) => ({ key, servers: [{ can }] })
  for (const key of routes) deepStrictEqual(modelChoices([available(key)]), [available(key)])
  deepStrictEqual(modelChoices([available(FLASH_ANGEL, false), available(OPEN_CODE_FLASH)]), [available(OPEN_CODE_FLASH)])
  console.log("OpenCode picker:", choices.join(", "))
  console.log("Stale entries, stars, manual settings, Teach and eligibility checked. Other providers remain available.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
