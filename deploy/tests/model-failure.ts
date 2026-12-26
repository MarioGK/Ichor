/** Regression checks for modelFailure classification and eligible stand-in filtering in pick. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-model-failure-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { clearLimits, LIMIT, limitHit, modelFailure, pick, spent } = await import("../../src/models.ts")
  const astra = "codex/gpt-6.3-astra:medium"
  const opus = "claudeAgent/claude-opus-5-6:medium"
  const other = "codex/other:medium"

  // 1. Overload and unavailable capacity are "capacity", never "limit".
  for (const text of [
    "Server overloaded",
    "The server alpha started nothing: Server overloaded",
    "Model is overloaded, please try again later",
    "Service unavailable",
    "Temporarily unavailable",
    "Anthropic API: 529 Overloaded",
    "OpenAI: HTTP 503 Service Unavailable",
    "OpenAI: at capacity",
    JSON.stringify({ provider: "anthropic", type: "overloaded_error", message: "Overloaded" }),
    JSON.stringify({ provider: "openai", status: 503, message: "Service unavailable" }),
    JSON.stringify({ message: "No capacity available right now" }),
  ]) {
    assert.equal(modelFailure(text), "capacity", `Expected capacity for: ${text}`)
    assert.equal(LIMIT.test(text), false, `LIMIT must reject capacity error: ${text}`)
    assert.equal(limitHit({ state: "failed", why: text, text: "", link: "" }), false, `limitHit must reject capacity: ${text}`)
  }

  // 2. Project-disabled refusals are "disabled", never "limit".
  for (const text of [
    'Provider instance "opencode" is disabled for project ed11a714-c74e-4323-b89a-6db228fdb295.',
    'The server a37-d0cd3b started nothing: Provider instance "opencode" is disabled for project abc.',
    JSON.stringify({ message: 'Provider instance "codex" is disabled for project xyz.' }),
    JSON.stringify('Provider instance "opencode" is disabled for project xyz.'),
  ]) {
    assert.equal(modelFailure(text), "disabled", `Expected disabled for: ${text}`)
    assert.equal(LIMIT.test(text), false, `LIMIT must reject disabled refusal: ${text}`)
    assert.equal(limitHit({ state: "failed", why: text, text: "", link: "" }), false, `limitHit must reject disabled: ${text}`)
  }

  // 3. Real provider rate/usage/quota errors are "limit" when matching the running model.
  for (const [text, model] of [
    ["OpenAI: HTTP 429 Too Many Requests", astra],
    ["Claude API rate limit reached. Try again later.", opus],
    ["You hit your usage limit", astra],
    ["You've hit your usage limit.", astra],
    [JSON.stringify({ providerInstanceId: "codex", code: "usage_limit_reached" }), astra],
    [JSON.stringify({ provider: "anthropic", type: "rate_limit_error" }), opus],
    [JSON.stringify({ provider: "openai", code: "insufficient_quota" }), astra],
    ["You have reached your Antigravity quota for this period.", "antigravity/gemini-4-neon:medium"],
  ] as const) {
    assert.equal(modelFailure(text, model), "limit", `Expected limit for ${model}: ${text}`)
    assert.equal(LIMIT.test(text, model), true)
    assert.equal(limitHit({ state: "failed", why: text, text: "", link: "" }, model), true)
  }

  // Provider mismatch and unrelated tool/service errors stay "other".
  for (const [text, model] of [
    ["git fetch failed: remote: API rate limit exceeded for GitHub", astra],
    ["HTTP 429 Too Many Requests from registry.npmjs.org", astra],
    ["EFBIG: file size limit exceeded while writing build.log", astra],
    ["The API returned 429.", astra],
    ["Syntax error at build.ts:429:1", astra],
    [JSON.stringify({ provider: "anthropic", type: "rate_limit_error" }), astra],
    ["You have reached your Antigravity quota for this period.", astra],
  ] as const) {
    assert.equal(modelFailure(text, model), "other", `Expected other for ${model}: ${text}`)
    assert.equal(LIMIT.test(text, model), false)
    assert.equal(limitHit({ state: "failed", why: text, text: "", link: "" }, model), false)
  }

  // Short completed answers: structured JSON or incidental mentions never trigger limit; bare quota response does.
  assert.equal(limitHit({ state: "done", text: "The API returned 429.", link: "" }, astra), false)
  assert.equal(limitHit({ state: "done", text: JSON.stringify({ done: true, note: "You hit your usage limit" }), link: "" }, astra), false)
  assert.equal(limitHit({ state: "done", text: "You hit your usage limit. Resets in 10m.", link: "" }, astra), true)
  assert.equal(limitHit({ state: "failed", why: 'The agent ended with "failed".', text: "You hit your usage limit.", link: "" }, astra), false)

  // 4. pick() with eligible: preserves primary, filters stand-ins at limit, distinguishes exhausted subset from all-limited.
  const p: Project = {
    id: "p-mf", name: "FailureTest", url: "https://example.invalid/repo", branch: "main", push: "ask",
    rule: "any", servers: [], fallback: "auto", allowed: { judge: [opus, other] },
    models: { god: astra, leader: astra, party: astra, judge: astra, helper: astra },
  }

  // Primary stays selected even when eligible(primary) returns false.
  assert.deepEqual(pick(p, "judge", { eligible: m => m !== astra }), { model: astra })

  // After a genuine limit, eligible filters stand-ins.
  spent(astra, "usage limit")
  assert.deepEqual(pick(p, "judge", { eligible: m => m === other }), { model: other })

  // When every non-limited stand-in is ineligible, report room/ineligibility — NOT every model limited.
  const noneEligible = pick(p, "judge", { eligible: () => false })
  assert.ok("wait" in noneEligible && noneEligible.cause === "room" && !/reached its limit/i.test(noneEligible.wait), JSON.stringify(noneEligible))

  // Ask mode honors explicit eligible stand-in and refuses to blame an ineligible stand-in as limited.
  const askProject: Project = { ...p, fallback: "ask" }
  assert.deepEqual(pick(askProject, "judge", { instead: { judge: other }, eligible: m => m === other }), { model: other })
  const askIneligible = pick(askProject, "judge", { instead: { judge: other }, eligible: () => false })
  assert.ok("wait" in askIneligible && askIneligible.cause === "room" && !/reached its limit/i.test(askIneligible.wait), JSON.stringify(askIneligible))

  // Explicit owner override stays chosen when not limited.
  assert.deepEqual(pick(askProject, "judge", { own: { judge: other }, eligible: () => false }), { model: other })

  // Primary returns after limits clear.
  clearLimits()
  assert.deepEqual(pick(p, "judge", { eligible: () => false }), { model: astra })

  // When all models are genuinely limited (not filtered out by eligible), still report cause "limit".
  spent(astra, "usage limit")
  spent(opus, "usage limit")
  spent(other, "usage limit")
  const allLimited = pick(p, "judge", { eligible: () => true })
  assert.ok("wait" in allLimited && allLimited.cause === "limit" && /reached its limit/i.test(allLimited.wait), JSON.stringify(allLimited))

  console.log("modelFailure and eligible pick filtering passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
