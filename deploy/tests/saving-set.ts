/** Saving must replace stale alternatives even when every primary already matches. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { changes, FLASH_ANGEL, sets } from "../../src/model-sets.ts"
import { modelChoices, OPEN_CODE_GLM } from "../../src/model-list.ts"

const astra = "codex/gpt-6.3-astra", opus = "claudeAgent/claude-opus-5-6"
const backup = "opencode/cliproxy/opencode-go/glm-5.3-fast"
const models = [astra, opus, FLASH_ANGEL, OPEN_CODE_GLM, backup, "codex/gpt-6.4-astra", "claudeAgent/claude-opus-5-7"].map(key => ({
  key, name: key, maker: "", levels: ["low", "medium"],
  servers: (key === backup ? ["beta-gods"] : key === OPEN_CODE_GLM ? ["delta"] : ["beta-gods", "delta"]).map(id => ({ id, can: true })),
}))
const list = modelChoices(models)
const saving = sets(list).find(s => s.id === "saving")!
assert.deepEqual(saving.models, { god: astra + ":low", leader: astra + ":medium", party: FLASH_ANGEL + ":low", judge: FLASH_ANGEL })
assert.deepEqual(saving.allowed, {
  god: [opus + ":low"], leader: [opus + ":medium", OPEN_CODE_GLM + ":medium"],
  party: [astra + ":low", opus + ":low"], judge: [backup],
})
const old = { judge: opus }
for (const set of sets(list)) {
  const review = changes(old, set).find(d => d.tier === "judge")!
  assert.equal(review.to, set.id === "saving" ? FLASH_ANGEL : opus)
  if (set.id !== "saving") assert.equal(set.allowed, undefined)
}
const restricted = sets(list.filter(m => m.key !== astra).map(m =>
  m.key === backup ? { ...m, servers: [{ id: "delta", can: true }] } : m))[2]!
assert.equal(restricted.models.god, opus + ":low")
assert.deepEqual(restricted.allowed?.judge, [])
assert.deepEqual(restricted.allowed?.leader, [OPEN_CODE_GLM + ":medium"])
assert.equal(sets(list.filter(m => m.key !== FLASH_ANGEL))[2]!.models.judge, undefined)

const home = mkdtempSync(join(tmpdir(), "ichor-saving-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.TS_KEY = ""
try {
  const { setProject } = await import("../../src/orders/project.ts")
  const { pick, spent } = await import("../../src/models.ts")
  const p = setProject({ url: "https://example.invalid/saving.git", models: saving.models, allowed: saving.allowed })
  assert.deepEqual(p.allowed, saving.allowed)
  assert.equal(p.fallback, "auto")
  assert.deepEqual(pick(p, "judge"), { model: FLASH_ANGEL })
  spent(FLASH_ANGEL)
  assert.deepEqual(pick(p, "judge"), { model: backup })
  assert.deepEqual(pick(p, "party"), { model: astra + ":low" })
  spent(astra)
  assert.deepEqual(pick(p, "god"), { model: opus + ":low" })
  assert.deepEqual(pick(p, "leader"), { model: opus + ":medium" })
  assert.deepEqual(pick(p, "party"), { model: opus + ":low" })
  spent(opus)
  assert.deepEqual(pick(p, "leader"), { model: OPEN_CODE_GLM + ":medium" })
  assert.ok("wait" in pick(p, "god"))
  spent(backup)
  assert.ok("wait" in pick(p, "judge"))
  console.log("God: Astra → Opus. Leader: Astra → Opus → GLM 5.4. Party: Flash → Astra → Opus.")
  console.log("Angel: Flash → GLM 5.3 Fast → wait.")
} finally { rmSync(home, { recursive: true, force: true }) }
