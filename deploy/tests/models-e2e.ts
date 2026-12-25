/**
 * Fast, offline end-to-end checks for Quest 21 (no network, no browser, no real server):
 * - Per-provider option ids and level clamping across all 4 providers
 * - Differing servers, unsigned-in provider, limited model, away server, 40-model catalog, old typed values
 * - Ready sets, example tailoring, missing-model detection, and honest workspace history (>=10 tasks)
 * - CSS and UI invariants (44px mobile limit-primary touch target, no gold in settings boxes, no "T3 Code" in UI words)
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { historyLine, MIN_TASKS, modelHistory } from "../../src/model-history.ts"
import { defaultOptionId, extractLevelOption, humanName, makerOf, pickLevel, plainWhy, windowMatches } from "../../src/model-list.ts"
import { changes, example, missing, named, sets, type Pickable } from "../../src/model-sets.ts"
import { goodFor, label, levelWords } from "../../src/model-words.ts"
import type { Quest, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const REPO = join(import.meta.dir, "../..")

// 1. All 4 provider option ids and level extraction / clamping.
const providerOpts: [string, string][] = [
  ["claudeAgent", "effort"],
  ["antigravity", "thought_level"],
  ["opencode", "variant"],
  ["codex", "reasoningEffort"],
]
for (const [prov, expected] of providerOpts) {
  need(defaultOptionId(prov) === expected, `Expected ${prov} -> ${expected}, got ${defaultOptionId(prov)}`)
}
need(
  JSON.stringify(extractLevelOption([{ id: "variant", values: ["t3:default", "low", "high", "max"], default: "t3:default" }]))
  === JSON.stringify({ optionId: "variant", levels: ["low", "high", "max"], level: undefined }),
  "extractLevelOption must strip t3:default from values and default",
)
need(pickLevel("max", ["low", "medium", "high", "xhigh"]) === "xhigh", "max must clamp to xhigh when model stops at xhigh")
need(pickLevel("medium", ["low", "high", "max"]) === "low", "medium must clamp to nearest lower (low)")
need(pickLevel("high", []) === undefined, "model with empty levels must send no level")
need(pickLevel("high", undefined) === "high", "unknown typed model must keep typed level unchanged")

// 2. 40-model catalog across two differing servers + unsigned provider + limited model.
const now = Date.parse("2026-12-25T14:00:00Z")
const until = now + 2 * 3600_000
const catalog: Pickable[] = [
  { key: "claudeAgent/claude-opus-5-6", name: "Claude Opus 5.6", maker: "Anthropic", levels: ["low", "medium", "high", "xhigh", "max"], level: "medium", servers: [{ id: "delta", can: true }, { id: "gamma", can: true }] },
  { key: "claudeAgent/claude-sonnet-5-6", name: "Claude Sonnet 5.6", maker: "Anthropic", levels: ["low", "medium", "high", "xhigh", "max"], level: "medium", servers: [{ id: "delta", can: true, until }, { id: "gamma", can: true, until }] },
  { key: "claudeAgent/claude-haiku-5-5", name: "Claude Haiku 5.5", maker: "Anthropic", levels: ["low", "medium", "high", "xhigh", "max"], level: "medium", servers: [{ id: "delta", can: true }, { id: "gamma", can: true }] },
  { key: "antigravity/gemini-4-neon", name: "Gemini Neon", maker: "Google", levels: ["low", "medium", "high", "xhigh"], level: "high", servers: [{ id: "delta", can: true }, { id: "gamma", can: true }] },
  { key: "codex/gpt-6.3-astra", name: "GPT-6.3 Astra", maker: "OpenAI", levels: ["low", "medium", "high", "xhigh", "max"], level: "medium", servers: [{ id: "delta", can: true }, { id: "gamma", can: false, why: "Not signed in" }] },
  { key: "cursor/grok-4", name: "Grok 4", maker: "xAI", levels: [], servers: [{ id: "delta", can: false, why: "Not signed in" }, { id: "gamma", can: false, why: "Not signed in" }] },
  ...Array.from({ length: 34 }, (_, i) => ({
    key: `opencode/opencode-go/extra-${i + 1}`,
    name: `Extra ${i + 1}`,
    maker: "Z.ai",
    levels: ["low", "high", "max"],
    servers: [{ id: "gamma", can: true }],
  })),
]
need(catalog.length === 40, "Catalog test fixture must have 40 models")

// Ready sets never pick unavailable models and show accurate diffs.
const ready = sets(catalog)
need(ready.length === 3 && ready.map(s => s.id).join(",") === "balanced,best,saving", "Expected 3 ready sets")
for (const s of ready) {
  for (const val of Object.values(s.models)) {
    need(!val?.startsWith("cursor/"), `Ready set ${s.id} picked unavailable model ${val}`)
  }
}
const diff = changes({ god: "legacyProv/old-typed:high", party: "claudeAgent/claude-opus-5-6:medium" }, ready[0]!)
need(diff.some(d => d.tier === "god" && !d.same && d.from === "legacyProv/old-typed:high"), "changes() must show diff from old typed value")

// Example text omits unavailable models; missing() detects unallowed models named in text.
const fullEx = example(catalog)
need(fullEx.includes("Gemini Neon builds:") && fullEx.includes("Claude Opus plans") && fullEx.includes("Claude Sonnet tries out") && fullEx.includes("Claude Haiku only looks up"), "Full example must include all 4 available families")
const noNeon = example(catalog.filter(m => m.key !== "antigravity/gemini-4-neon"))
need(!noNeon.includes("Gemini Neon") && noNeon.includes("what others built"), "Example must omit unavailable Gemini Neon")
const miss = missing(fullEx, catalog, ["claudeAgent/claude-opus-5-6:medium", "claudeAgent/claude-sonnet-5-6:medium"])
need(miss.some(m => m.startsWith("antigravity/gemini-4-neon")) && miss.some(m => m.startsWith("claudeAgent/claude-haiku-5-5")), `missing() missed Neon/Haiku: ${JSON.stringify(miss)}`)
need(!named("Grok 4", catalog).length, "Unavailable models must not be returned by named()")

// 3. History stays honest: undefined under MIN_TASKS, exact counts at >= MIN_TASKS, excuses limit/server/merge retries.
const quests: Quest[] = []
const tasks: Task[] = []
for (let i = 1; i <= MIN_TASKS; i++) {
  const qid = `q-${i}`
  const t0 = now - i * 10 * 60_000
  const ev: Quest["events"] = [
    { at: t0, what: "begun", n: 1, server: "gamma", model: "antigravity/gemini-4-neon:high" },
    ...(i === 1 ? [
      { at: t0 + 60_000, what: "again" as const, n: 1, who: "task" as const, cause: "limit" as const, why: "429 rate limit", model: "antigravity/gemini-4-neon:high" },
      { at: t0 + 120_000, what: "begun" as const, n: 1, server: "gamma", model: "antigravity/gemini-4-neon:high" },
      { at: t0 + 300_000, what: "done" as const, n: 1, server: "gamma" },
    ] : i === 2 ? [
      { at: t0 + 60_000, what: "again" as const, n: 1, who: "task" as const, why: "test failed", model: "antigravity/gemini-4-neon:high" },
      { at: t0 + 120_000, what: "begun" as const, n: 1, server: "gamma", model: "antigravity/gemini-4-neon:high" },
      { at: t0 + 360_000, what: "done" as const, n: 1, server: "gamma" },
    ] : [
      { at: t0 + 240_000, what: "done" as const, n: 1, server: "gamma" },
    ]),
  ]
  quests.push({ id: qid, n: i, project: "p1", title: `Q${i}`, goal: "G", state: "delivered", round: 1, at: t0, ended: t0 + 360_000, events: ev })
  tasks.push({ id: `${qid}-1`, quest: qid, n: 1, title: `T${i}`, brief: "B", role: "builder", after: [], state: "done", tries: i <= 2 ? 2 : 1 })
}
const hist = modelHistory(quests, tasks, "p1")
const neonStats = hist["antigravity/gemini-4-neon"]
need(neonStats && neonStats.enough && neonStats.tasks === 10 && neonStats.firstTry === 9,
  `Excused limit retry must not count against first-try (expected 9/10): ${JSON.stringify(neonStats)}`)
need(historyLine(neonStats)?.includes("9 of 10 tasks passed at the first try"), `Unexpected historyLine: ${historyLine(neonStats)}`)
need(historyLine({ model: "x/y", tasks: 9, firstTry: 9, medianMinutes: 2, enough: false }) === undefined, "Under 10 tasks must produce no historyLine")

// 4. Plain human words, window matching, and zero "T3 Code" leakage.
need(label("antigravity/gemini-4-neon:xhigh", catalog) === "Gemini Neon, very high", `Unexpected label: ${label("antigravity/gemini-4-neon:xhigh", catalog)}`)
need(levelWords("xhigh") === "Very high" && levelWords("max") === "Most", "Unexpected levelWords")
need(humanName("zai-coding-plan/glm-5.4", "glm-5.4") === "GLM-5.4", "Slug-like label must become GLM-5.4")
need(makerOf("opencode", "zai-coding-plan/glm-5.4") === "Z.ai", "Maker of GLM-5.4 must be Z.ai")
need(Boolean(goodFor("antigravity/gemini-4-neon")) && goodFor("unknown/custom-v1") === undefined, "goodFor must be honest for unknown models")
need(!windowMatches("antigravity", "3p-weekly", "gemini-4-neon") && windowMatches("antigravity", "3p-weekly", "claude-opus-5-5"), "3p window must match Claude/GPT only")
const cleanReason = plainWhy("Codex CLI is not signed in. Sign in to T3 Code first.", "provider")
need(cleanReason === "Not signed in" && !/t3 code/i.test(cleanReason), `plainWhy leaked raw words: ${cleanReason}`)

// 5. CSS & UI invariants fixed in Task 6.
const modelsCss = readFileSync(join(REPO, "src/web/models.css"), "utf8")
need(/\.mp-limit-trigger\.mp-limit-primary\.mp-trigger\s*\{\s*min-height:\s*44px/.test(modelsCss),
  "Mobile CSS must enforce min-height: 44px on .mp-limit-trigger.mp-limit-primary.mp-trigger")
need(/\.ms-missing\s*\{[^}]*border-color:\s*var\(--seam-2\)/.test(modelsCss) && /\.ms-confirm\s*\{[^}]*border-color:\s*var\(--seam-2\)/.test(modelsCss),
  "Settings boxes (.ms-missing, .ms-confirm) must not use gold (--ask) border")
need(/\.mp-star\[aria-pressed=true\]:hover:not\(:disabled\)\s*\{\s*color:\s*var\(--bright\)/.test(modelsCss),
  "Starred favourite icon must keep blood-red color on hover")

for (const rel of ["src/web/models.tsx", "src/web/model-settings.tsx", "src/web/model-places.tsx", "src/model-words.ts", "src/model-sets.ts", "src/model-history.ts"]) {
  const src = readFileSync(join(REPO, rel), "utf8")
  need(!/t3 code/i.test(src), `"T3 Code" must not appear in ${rel}`)
}

console.log("All models-e2e checks passed.")
