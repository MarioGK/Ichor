/** Auto for God, Leader and Party: strong models first, moved only by measured outcomes, speed and fresh quota. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chooseModel, headroom, records, type Outcome } from "../../src/adaptive-route.ts"
import type { Account } from "../../src/quota-member.ts"
import type { Project, Quest } from "../../src/types.ts"

const HOUR = 3_600_000, now = Date.now()
const opus = "claudeAgent/claude-opus-5-6:medium", astra = "codex/gpt-6.3-astra:medium", neon = "antigravity/gemini-4-neon:medium"
const sonnet = "claudeAgent/claude-sonnet-5-6:medium", glm = "opencode/zai-coding-plan/glm-5.4"
const flash = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash", helium = "antigravity/gemini-helium:medium"

const made = (model: string, good: number, bad: number, minutes = 5): Outcome[] =>
  Array.from({ length: good + bad }, (_, i) => ({ model, at: now - i * 60_000, good: i < good, ms: minutes * 60_000 }))
const account = (provider: Account["provider"], left: number, hours = 168, reset = now + hours * HOUR): Account =>
  ({ key: `${provider}${left}`, provider, week: { left, reset, hours } })
function choose(saved: string, models: string[], x: { outcomes?: Outcome[]; accounts?: Account[]; at?: number; current?: string; demand?: "routine" } = {}) {
  return chooseModel({ saved, models, current: x.current, demand: x.demand, records: records(x.outcomes ?? [], now),
    room: m => headroom(m, x.accounts ?? [], x.at ?? now, now) })
}

// The large models lead. Among them nothing moves without evidence.
assert.deepEqual(choose(opus, [astra, neon]), { model: opus })
assert.equal(choose(glm, [astra, opus]).model, astra)
assert.match(choose(sonnet, [opus]).why!, /stronger at demanding work/)
assert.deepEqual(choose(opus, ["claudeAgent/claude-opus-5-6:high"]), { model: opus })
// Small independent work goes the other way.
assert.equal(choose(opus, [astra, helium], { demand: "routine" }).model, helium)
assert.deepEqual(choose(flash, [helium, astra], { demand: "routine" }), { model: flash })

// One bad turn is noise. Many are not.
assert.equal(choose(opus, [astra], { outcomes: made(opus, 0, 1) }).model, opus)
const unreliable = choose(opus, [astra], { outcomes: [...made(opus, 8, 12), ...made(astra, 20, 0)] })
assert.equal(unreliable.model, astra)
assert.match(unreliable.why!, /finished more/)
assert.equal(choose(opus, [astra], { outcomes: made(opus, 0, 2) }).model, astra)
// Outcomes older than thirty days, or from the future, are not evidence.
assert.equal(records(made(opus, 0, 20).map(o => ({ ...o, at: now - 31 * 24 * HOUR })), now).size, 0)
assert.equal(records([{ model: opus, at: now + HOUR, good: false }], now).size, 0)

// Speed needs five measured turns on both sides, and a fast failure is not fast.
assert.equal(choose(opus, [astra], { outcomes: [...made(opus, 20, 0, 20), ...made(astra, 20, 0, 5)] }).model, astra)
assert.equal(choose(opus, [astra], { outcomes: [...made(opus, 20, 0, 20), ...made(astra, 4, 0, 5)] }).model, opus)
assert.equal(records([...made(opus, 5, 0, 10), ...made(opus, 0, 5, 1)], now).get("claudeAgent/claude-opus-5-6")!.medianMs, 10 * 60_000)

// Fresh low quota moves the work. Stale, future, missing, disconnected or already reset numbers say nothing.
const low = [account("claude", 10), account("codex", 90)]
assert.match(choose(opus, [astra], { accounts: low }).why!, /more quota left/)
assert.equal(choose(opus, [astra], { accounts: low, at: now - HOUR }).model, opus)
assert.equal(choose(opus, [astra], { accounts: low, at: now + HOUR }).model, opus)
assert.equal(headroom(opus, low, undefined, now), undefined)
assert.equal(headroom(opus, [{ ...account("claude", 10), off: true }], now, now), undefined)
assert.equal(headroom(opus, [account("claude", 0, 5, now - 1)], now, now), undefined)
assert.equal(headroom(flash, low, now, now), undefined)
// What comes back in an hour is there to be used. The tightest window counts.
assert.equal(headroom(opus, [account("claude", 20, 5, now + HOUR)], now, now), 100)
assert.equal(headroom(opus, [{ ...account("claude", 80), now: { left: 2, reset: now + HOUR, hours: 5 } }], now, now), 0)
// A small recovery does not send the conversation back.
const some = [account("claude", 40), account("codex", 90)]
assert.equal(choose(opus, [astra], { accounts: some, current: astra }).model, astra)
assert.equal(choose(opus, [astra], { accounts: [account("claude", 60), account("codex", 90)], current: astra }).model, opus)

const home = mkdtempSync(join(tmpdir(), "ichor-adaptive-"))
process.env.ICHOR_HOME = home
process.env.TS_KEY = ""
try {
  const { save } = await import("../../src/store.ts")
  const { pick, spent, clearLimits } = await import("../../src/models.ts")
  const { adaptiveModel, forgetAdaptive, pickAdaptive, quotaSource } = await import("../../src/adaptive.ts")
  const { limitReason, pickFor } = await import("../../src/engine/threads.ts")
  save("server", { id: "one", name: "one", ssh: "one", on: true } as never)
  const p: Project = {
    id: "p", name: "Lantern", url: "", branch: "main", push: "ask", rule: "any", servers: [],
    models: { god: sonnet, leader: sonnet, party: sonnet, helper: sonnet, judge: flash },
    allowed: { god: [astra, neon], leader: [astra, opus] }, fallback: "auto",
  }
  save("project", p)
  const q = { id: "q", project: "p", n: 1, state: "planning", at: now, title: "", goal: "", round: 1 } as unknown as Quest
  assert.deepEqual(pick(p, "god"), { model: sonnet }, "without the automatic order nothing changes")
  assert.deepEqual(pickAdaptive(p, "god"), { model: astra })
  assert.deepEqual(pickFor(p, "leader", q), { model: astra })
  assert.match(limitReason(p, q, "leader", astra)!, /^Using .*Astra.* instead of .*Sonnet.*: it is stronger at demanding work\.$/i)

  // Everything the owner fixed stays fixed.
  assert.deepEqual(pickFor(p, "leader", { ...q, own: { leader: sonnet } } as Quest), { model: sonnet })
  assert.deepEqual(pickFor(p, "leader", { ...q, instead: { leader: opus } } as Quest), { model: sonnet })
  assert.deepEqual(pickFor(p, "leader", q, opus), { model: opus })
  for (const fixed of [{ fallback: "ask" }, { fallback: undefined }, { partyOrder: "configured" }, { allowed: {} }, { allowed: { god: [sonnet] } },
    { voiceDelivery: { "claudeAgent/claude-sonnet-5-6": "audio" } }] as Partial<Project>[])
    assert.deepEqual(pickAdaptive({ ...p, ...fixed }, "god"), { model: sonnet }, JSON.stringify(fixed))
  assert.deepEqual(pick(p, "judge", { prefer: () => assert.fail("The Angel has no automatic order") }), { model: flash })
  assert.deepEqual(pick(p, "god", { prefer: () => opus }), { model: sonnet }, "an unlisted model can never be chosen")

  // Limits, server listings and the steps of one turn still decide first.
  assert.deepEqual(pickAdaptive(p, "god", { eligible: m => m !== astra }), { model: neon })
  assert.deepEqual(pickAdaptive(p, "god", {}, sonnet), { model: sonnet })
  spent(astra)
  assert.deepEqual(pickAdaptive(p, "god"), { model: neon })
  assert.deepEqual(pickAdaptive(p, "god", {}, astra), { model: neon })
  spent(neon); spent(sonnet)
  assert.equal("wait" in pickAdaptive(p, "god"), true)
  clearLimits()

  // Stored turns count. A quota stop does not count against the model.
  const turns = (model: string, state: "done" | "failed", why?: string) => Array.from({ length: 20 }, (_, i) => ({
    started: now - (i + 2) * HOUR, ended: now - (i + 2) * HOUR + 60_000, thread: `${model}${i}`, server: "one", model, state, ...(why && { why }) }))
  save("project", { ...p, godTurns: turns(astra, "failed", "The model has reached its limit.") })
  forgetAdaptive()
  assert.deepEqual(pickAdaptive(p, "god"), { model: astra })
  save("project", { ...p, godTurns: turns(astra, "failed", "The answer could not be read.") })
  assert.deepEqual(pickAdaptive(p, "god"), { model: astra }, "one reading of the history serves a minute")
  forgetAdaptive()
  assert.deepEqual(pickAdaptive(p, "god"), { model: neon })
  quotaSource.read = () => ({ at: Date.now(), accounts: [account("antigravity", 1)] })
  assert.deepEqual(pickAdaptive(p, "god"), { model: sonnet })
  assert.equal(adaptiveModel(p, "routine", { saved: flash, models: [helium] }).model, flash)
  console.log("Auto put the large models first, followed outcomes and quota, and kept every fixed choice.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
