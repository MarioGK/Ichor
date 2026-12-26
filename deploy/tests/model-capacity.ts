/** A different thinking level still spends the same allowance. Provider overload expires without changing quota. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project } from "../../src/types.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-capacity-"))
process.env.ICHOR_HOME = home
process.env.TS_KEY = ""
try {
  const models = await import("../../src/models.ts")
  const { pick, clearLimits, spent, atLimit, modelFailure } = models
  const opus = "claudeAgent/claude-opus-5-6:medium", high = "claudeAgent/claude-opus-5-6:high"
  const astra = "codex/gpt-6.3-astra:medium", neon = "antigravity/gemini-4-neon"
  const p: Project = {
    id: "p", name: "Lantern", url: "", branch: "main", push: "ask", rule: "any", servers: [],
    models: { leader: opus, god: high, party: astra, helper: neon, judge: FLASH_ANGEL },
    allowed: { leader: [high] }, fallback: "auto",
  }
  spent(opus)
  assert.deepEqual(pick(p, "leader"), { model: astra })
  assert.equal("wait" in pick({ ...p, allowed: { leader: [opus] } }, "leader"), true)
  const restricted = { ...p, allowed: { leader: [high, neon] } }
  assert.deepEqual(pick(restricted, "leader"), { model: neon })
  spent(neon)
  assert.equal("wait" in pick(restricted, "leader"), true)
  assert.equal("wait" in pick({ ...p, fallback: "ask" }, "leader"), true)
  clearLimits()
  console.log("Opus medium and high share quota. Automatic used Astra. A real restricted list stayed restricted.")
  for (const msg of ["The selected model is out of capacity.", "The model 'opus' is at capacity.", "model_capacity_exceeded", "Anthropic API: 529 Overloaded", '{"provider":"claudeAgent","status":503}']) {
    assert.equal(modelFailure(msg, opus), "capacity")
  }
  for (const msg of ["git fetch: HTTP 503 Service unavailable", "npm registry is overloaded", '{"message":"git fetch: HTTP 503"}', "OpenAI: at capacity"]) {
    assert.equal(modelFailure(msg, opus), "other")
  }
  const report = { state: "failed" as const, text: "", link: "", diagnostic: "Model is out of capacity" }
  assert.equal(models.recordModelFailure(opus, { ...report, lost: true }), undefined)
  assert.equal(models.recordModelFailure(opus, { ...report, state: "done", text: "HTTP 503 when testing the service" }), undefined)
  for (const error of [
    new Error("The server alpha started nothing: Anthropic API: 529 Overloaded"),
    Object.assign(new Error("The server alpha did not take the message."), { diagnostic: "The selected model is at capacity." }),
  ]) {
    assert.equal(models.recordModelError(opus, error)?.cause, "room")
    assert.deepEqual(pick(p, "leader"), { model: astra })
    assert.equal(models.limited.size, 0)
    clearLimits()
  }
  const clock = Date.now
  try {
    assert.match(models.recordModelFailure(opus, report)!.why, /capacity/)
    assert.equal(atLimit(opus), false)
    assert.deepEqual(pick(p, "leader"), { model: astra })
    assert.deepEqual(pick(restricted, "leader"), { model: neon })
    assert.deepEqual(pick({ ...restricted, allowed: { leader: [high, neon, astra] } }, "leader", { eligible: m => m !== neon }), { model: astra })
    assert.equal("wait" in pick({ ...p, fallback: "ask" }, "leader"), true)
    models.recordModelFailure(FLASH_ANGEL, report)
    assert.equal("wait" in pick(p, "judge"), true)
    assert.deepEqual(pick({ ...p, allowed: { judge: [astra] } }, "judge"), { model: astra })
    assert.deepEqual(pick(p, "judge", { own: { judge: neon } }), { model: neon })
    assert.equal(models.limited.size, 0)
    Date.now = () => clock() + 61_000
    assert.deepEqual(pick(p, "leader"), { model: opus })
    assert.deepEqual(pick(p, "judge"), { model: FLASH_ANGEL })
  } finally { Date.now = clock }
  console.log("Overload skipped the busy model for one minute without writing quota. Angel used only approved alternatives.")
} finally { rmSync(home, { recursive: true, force: true }) }
