/** Deterministic Auto scoring checks for DeepSeek Flash on routine tasks, quota depletion, and preserved guards. */
import assert from "node:assert/strict"
import { chooseModel, exhausted, headroom, parts, records, type Outcome } from "../../src/adaptive-route.ts"
import type { Account } from "../../src/quota-member.ts"

const HOUR = 3_600_000, now = 1_767_000_000_000
const flash = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"
const opus = "claudeAgent/claude-opus-5-6:medium"
const astra = "codex/gpt-6.3-astra:medium"
const sonnet = "claudeAgent/claude-sonnet-5-6:medium"
const helium = "antigravity/gemini-helium:medium"
const neon = "antigravity/gemini-4-neon:medium"

const acct = (provider: Account["provider"], left: number, hours = 168, reset = now + hours * HOUR): Account =>
  ({ key: `${provider}-${left}-${hours}`, provider, week: { left, reset, hours } })
const runs = (model: string, good: number, bad: number, minutes = 5): Outcome[] =>
  Array.from({ length: good + bad }, (_, i) => ({ model, at: now - (i + 1) * 60_000, good: i < good, ms: minutes * 60_000 }))
const pick = (saved: string, models: string[], x: {
  demand?: "routine" | "demanding"
  outcomes?: Outcome[]
  accounts?: Account[]
  at?: number
  current?: string
} = {}) => {
  const accounts = x.accounts ?? [], at = x.at ?? now
  return chooseModel({
    saved,
    models,
    current: x.current,
    demand: x.demand,
    records: records(x.outcomes ?? [], now),
    room: m => headroom(m, accounts, at, now),
    empty: m => exhausted(m, accounts, at, now),
  })
}

const full = [acct("antigravity", 100), acct("claude", 100), acct("codex", 100)]
const lowHelium = [acct("antigravity", 40), acct("claude", 100), acct("codex", 100)]
const depletedHelium = [acct("antigravity", 0), acct("claude", 100), acct("codex", 100)]
const depletedStrong = [acct("antigravity", 0), acct("claude", 0), acct("codex", 0)]
const lowStrong = [acct("antigravity", 100), acct("claude", 10), acct("codex", 10)]

// 1. Routine independent task: Flash must win ties against Helium on full quota regardless of list order.
const tieFull = pick(opus, [helium, flash], { demand: "routine", accounts: full })
assert.equal(tieFull.model, flash, `expected Flash to beat Helium on routine tie (full quota), got ${tieFull.model}`)
assert.match(tieFull.why ?? "", /small independent work/)

// 2. Routine independent task: Flash must beat a saved Helium model as soon as Helium drops behind pace (40%).
const behindPace = pick(helium, [flash], { demand: "routine", accounts: lowHelium })
assert.equal(behindPace.model, flash, `expected Flash to beat behind-pace Helium (40%), got ${behindPace.model}`)
assert.match(behindPace.why ?? "", /more quota left/)

// 3. Routine independent task: full-quota saved Helium still stays (preserves explicit saved stability and worker slot spread).
assert.deepEqual(pick(helium, [flash], { demand: "routine", accounts: full }), { model: helium })

// 4. Routine independent task: depleted Helium always falls back to Flash.
const emptyHelium = pick(helium, [flash, astra], { demand: "routine", accounts: depletedHelium })
assert.equal(emptyHelium.model, flash)
assert.match(emptyHelium.why ?? "", /more quota left/)

// 5. Routine independent task: unmeasured saved strong model still compares timed routine peers by speed (symmetrically).
const flashFaster = pick(opus, [helium, flash], {
  demand: "routine",
  accounts: full,
  outcomes: [...runs(helium, 10, 0, 20), ...runs(flash, 10, 0, 2)],
})
assert.equal(flashFaster.model, flash, `expected faster Flash peer to win, got ${flashFaster.model}`)
const heliumFaster = pick(opus, [flash, helium], {
  demand: "routine",
  accounts: full,
  outcomes: [...runs(flash, 10, 0, 20), ...runs(helium, 10, 0, 2)],
})
assert.equal(heliumFaster.model, helium, `expected faster Helium peer to win symmetrically, got ${heliumFaster.model}`)
// Proven Helium still beats unproven Flash when Flash is not the saved model.
assert.equal(pick(opus, [helium, flash], {
  demand: "routine",
  accounts: full,
  outcomes: runs(helium, 10, 0, 5),
}).model, helium)

// 6. Real failures still move routine work off Flash; one failure stays noise.
assert.equal(pick(flash, [helium], { demand: "routine", accounts: full, outcomes: runs(flash, 0, 1) }).model, flash)
const twoFaults = pick(flash, [helium], { demand: "routine", accounts: full, outcomes: runs(flash, 0, 2) })
assert.equal(twoFaults.model, helium)
assert.match(twoFaults.why ?? "", /finished more/)

// 7. Big demanding work (God / Leader / demanding Party) stays on strong models when quota exists.
assert.deepEqual(pick(opus, [astra, flash], { demand: "demanding", accounts: full }), { model: opus })
assert.equal(pick(sonnet, [opus, flash], { demand: "demanding", accounts: full }).model, opus)
assert.equal(pick(opus, [astra, flash], { demand: "demanding", accounts: [acct("claude", 0), acct("codex", 100)] }).model, astra)
assert.deepEqual(pick(opus, [neon, flash], {
  demand: "demanding",
  accounts: full,
  outcomes: [...runs(neon, 10, 0, 2), ...runs(astra, 10, 0, 20)],
}), { model: opus }, "unmeasured saved strong model must not be displaced by fallback peer speed")
// Only when strong accounts are depleted/exhausted does demanding work fall back to Flash.
assert.equal(pick(opus, [astra, flash], { demand: "demanding", accounts: depletedStrong }).model, flash)
assert.equal(pick(opus, [flash], { demand: "demanding", accounts: lowStrong }).model, flash)

// 8. Non-Flash DeepSeek (Pro) never receives the Flash routine preference, and Flash quota stays unread (undefined).
assert.ok(parts(flash, undefined, undefined, undefined, "routine").start > parts(helium, undefined, undefined, undefined, "routine").start)
assert.equal(parts("opencode/deepseek/deepseek-v4-pro", undefined, undefined, undefined, "routine").start, 0)
assert.equal(headroom(flash, full, now, now), undefined)

console.log("adaptive-flash-ranking: Flash wins routine ties, behind-pace and depleted pools; failures, speed symmetry, and demanding strong models stay intact.")
