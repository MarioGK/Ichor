/**
 * Checks for src/model-words.ts, src/model-sets.ts, and src/model-history.ts:
 * maker descriptions, level names, labels (including old typed values), ready sets across
 * differing server lists and missing models/levels, exact example text variants, model-name
 * matching in English and Portuguese without false hits, and per-model task history.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { historyLine, MIN_TASKS, modelHistory } from "../../src/model-history.ts"
import { BALANCED, changes, example, missing, named, sets, TIERS } from "../../src/model-sets.ts"
import { goodFor, isThere, label, levelWords, type Pickable } from "../../src/model-words.ts"
import type { Happened, Quest, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function sameJson(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${what}:\n  expected: ${b}\n  actual:   ${a}`)
}

const mk = (
  key: string,
  name: string,
  maker: string,
  levels: string[],
  servers: Pickable["servers"] = [{ id: "gamma", can: true }],
  level?: string,
): Pickable => ({ key, name, maker, levels, ...(level && { level }), servers })

const FULL: Pickable[] = [
  mk("claudeAgent/claude-opus-5-6", "Claude Opus 5.6", "Anthropic", ["low", "medium", "high", "max"], [{ id: "gamma", can: true }, { id: "delta", can: true }], "medium"),
  mk("claudeAgent/claude-sonnet-5-6", "Claude Sonnet 5.6", "Anthropic", ["low", "medium", "high", "max"], [{ id: "gamma", can: true }], "medium"),
  mk("claudeAgent/claude-fable-5-2", "Claude Fable 5.2", "Anthropic", ["low", "medium", "high", "max"], [{ id: "gamma", can: true }], "high"),
  mk("claudeAgent/claude-haiku-5-5", "Claude Haiku 5.5", "Anthropic", ["low", "medium", "high", "max"], [{ id: "gamma", can: true }], "low"),
  mk("antigravity/claude-opus-4-6", "Claude Opus 4.6", "Anthropic", ["low", "medium", "high"], [{ id: "gamma", can: true }]),
  mk("antigravity/gemini-4-neon", "Gemini Neon", "Google", ["low", "medium", "high", "xhigh"], [{ id: "gamma", can: true }, { id: "delta", can: true }], "high"),
  mk("antigravity/gemini-4-hydrogen", "Gemini Hydrogen", "Google", ["low", "medium", "high", "xhigh"], [{ id: "gamma", can: true }], "medium"),
  mk("antigravity/gemini-helium", "Gemini Helium", "Google", ["low", "medium", "high", "xhigh"], [{ id: "gamma", can: true }], "medium"),
  mk("opencode/zai-coding-plan/glm-5.4", "GLM-5.4", "Z.ai", ["none", "low", "high", "max"], [{ id: "gamma", can: true }], "high"),
  mk("opencode/zai-coding-plan/glm-5.3-flash", "GLM-5.3 Flash", "Z.ai", ["none", "low", "high", "max"], [{ id: "gamma", can: true }], "low"),
  mk("opencode/opencode-go/deepseek-v4-pro", "DeepSeek V4 Pro", "DeepSeek", ["none", "low", "high", "max"], [{ id: "gamma", can: true }], "high"),
  mk("opencode/opencode-go/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "DeepSeek", ["none", "low", "high", "max"], [{ id: "gamma", can: true }], "low"),
  mk("codex/gpt-6.3-astra", "GPT-6.3 Astra", "OpenAI", ["low", "medium", "high", "xhigh"], [{ id: "delta", can: true }], "high"),
  mk("codex/gpt-6.2-sol", "GPT-6.2 Sol", "OpenAI", ["low", "medium", "high", "xhigh"], [{ id: "delta", can: true }], "medium"),
  mk("codex/gpt-6.1-terra", "GPT-6.1 Terra", "OpenAI", ["low", "medium", "high", "xhigh"], [{ id: "delta", can: true }], "medium"),
  mk("codex/gpt-6-luna", "GPT-6 Luna", "OpenAI", ["low", "medium", "high", "xhigh"], [{ id: "delta", can: true }], "low"),
]

// 1. goodFor: all 15 families across versions, plain, no numbers/superlatives, undefined for unknown.
{
  const families = [
    "claudeAgent/claude-opus-5-6",
    "claudeAgent/claude-opus-7-0",
    "claudeAgent/claude-sonnet-5-6",
    "claudeAgent/claude-haiku-5-5",
    "claudeAgent/claude-fable-5-2",
    "antigravity/gemini-4-neon",
    "antigravity/gemini-5-neon",
    "antigravity/gemini-4-hydrogen",
    "antigravity/gemini-helium",
    "codex/gpt-6.3-astra",
    "codex/gpt-6.2-sol",
    "codex/gpt-6.1-terra",
    "codex/gpt-6-luna",
    "opencode/zai-coding-plan/glm-5.4",
    "opencode/zai-coding-plan/glm-5.3-flash",
    "opencode/opencode-go/deepseek-v4-pro",
    "opencode/opencode-go/deepseek-v4.1-flash",
  ]
  const banned = /\d|\b(best|worst|fastest|strongest|cheapest|lightest|most|least|ultimate|flagship|frontier|peak|t3)\b/i
  for (const id of families) {
    const s = goodFor(id)
    need(typeof s === "string" && s.length > 10 && s.length < 120 && s.endsWith("."), `Bad goodFor for ${id}: ${s}`)
    need(!banned.test(s), `goodFor for ${id} must have no numbers, superlatives or T3 mention: ${s}`)
  }
  need(goodFor("claudeAgent/claude-opus-5-6") === goodFor("claudeAgent/claude-opus-9-1"), "goodFor must match by family, not version")
  need(goodFor(FULL[0]!) === goodFor("claudeAgent/claude-opus-5-6:high"), "goodFor must accept both Pickable and string")
  need(goodFor("custom/my-unknown-model") === undefined, "unknown model must return undefined")
  need(goodFor("opencode/deepseek-v4") === undefined, "bare deepseek without pro/flash must return undefined")
  need(goodFor("custom/neon-db") === undefined, "non-gemini neon must return undefined")
}

// 2. levelWords and label (known models, old typed values, never throws).
{
  need(levelWords("none") === "No extra thinking", `none -> ${levelWords("none")}`)
  need(levelWords("low") === "Low", `low -> ${levelWords("low")}`)
  need(levelWords("medium") === "Medium", `medium -> ${levelWords("medium")}`)
  need(levelWords("high") === "High", `high -> ${levelWords("high")}`)
  need(levelWords("xhigh") === "Very high", `xhigh -> ${levelWords("xhigh")}`)
  need(levelWords("max") === "Most", `max -> ${levelWords("max")}`)
  need(levelWords("ultra") === "Ultra", `ultra -> ${levelWords("ultra")}`)
  need(levelWords("custom_budget") === "custom_budget", "unknown level kept as-is")

  need(label("antigravity/gemini-4-neon:high", FULL) === "Gemini Neon, high", `label neon high: ${label("antigravity/gemini-4-neon:high", FULL)}`)
  need(label("antigravity/gemini-4-neon:xhigh", FULL) === "Gemini Neon, very high", `label neon xhigh: ${label("antigravity/gemini-4-neon:xhigh", FULL)}`)
  need(label("claudeAgent/claude-opus-5-6:max", FULL) === "Claude Opus 5.6, most", `label opus max: ${label("claudeAgent/claude-opus-5-6:max", FULL)}`)
  need(label("opencode/zai-coding-plan/glm-5.4:none", FULL) === "GLM-5.4, no extra thinking", `label glm none: ${label("opencode/zai-coding-plan/glm-5.4:none", FULL)}`)
  need(label("antigravity/gemini-4-neon", FULL) === "Gemini Neon", "label without level")

  // Old typed values not in the list: readable form of the id.
  need(label("claudeAgent/claude-opus-4-1:high", FULL) === "Claude Opus 4.1, high", `old claude label: ${label("claudeAgent/claude-opus-4-1:high", FULL)}`)
  need(label("opencode/zai-coding-plan/glm-4.7-flash:low", FULL) === "GLM 4.7 Flash, low", `old glm label: ${label("opencode/zai-coding-plan/glm-4.7-flash:low", FULL)}`)
  need(label("openai/gpt-5-mini", FULL) === "GPT 5 Mini", `old gpt label: ${label("openai/gpt-5-mini", FULL)}`)
  need(label("opencode/deepseek-v3-pro:max", FULL) === "DeepSeek V3 Pro, most", `old deepseek label: ${label("opencode/deepseek-v3-pro:max", FULL)}`)

  // Never throws on empty or strange inputs.
  need(label("", FULL) === "", "empty label")
  need(label(":", FULL) === ":", "colon label must not throw")
  need(label(null as unknown as string, FULL) === "", "null label must not throw")
}

// 3. Exact example text: full, without Neon, without Sonnet, with nothing, and with Neon signed out.
{
  const EXACT =
    "Gemini Neon builds: most tasks, pages and pictures, and reviews with fresh eyes. " +
    "Claude Opus plans and takes what is hard or risky: the engine, saving, security, repairs that failed once. " +
    "Claude Sonnet tries out what Neon built and takes medium tasks. " +
    "Claude Haiku only looks up and runs checks, never the last word. " +
    "When one has reached its limit, take the next one that is free. " +
    "Whoever built something never checks it."

  const fullEx = example(FULL)
  need(fullEx === EXACT, `Exact example mismatch:\n  expected: ${EXACT}\n  actual:   ${fullEx}`)
  need(fullEx.length <= 1000, `Example exceeds 1000 chars: ${fullEx.length}`)

  // Without Neon (either absent or can=false on all servers).
  const noNeonList = FULL.map(m => m.key === "antigravity/gemini-4-neon" ? { ...m, servers: [{ id: "gamma", can: false, why: "not signed in" }] } : m)
  const noNeon = example(noNeonList)
  need(!noNeon.includes("Neon"), `Example without Neon must not mention Neon: ${noNeon}`)
  need(noNeon.includes("Claude Sonnet tries out what others built and takes medium tasks."), `Sonnet sentence without Neon wrong: ${noNeon}`)
  need(noNeon.includes("Claude Opus plans") && noNeon.includes("Claude Haiku only looks up"), `Other sentences must stay: ${noNeon}`)

  // Without Sonnet.
  const noSonnet = example(FULL.filter(m => !m.key.includes("sonnet")))
  need(!noSonnet.includes("Sonnet"), `Example without Sonnet must not mention Sonnet: ${noSonnet}`)
  need(noSonnet.includes("Gemini Neon builds") && noSonnet.includes("Claude Opus plans") && noSonnet.includes("Claude Haiku only looks up"), `Other sentences must stay without Sonnet: ${noSonnet}`)

  // With nothing (empty list, or only unrelated models).
  const TAIL = "When one has reached its limit, take the next one that is free. Whoever built something never checks it."
  need(example([]) === TAIL, `Empty example mismatch: ${example([])}`)
  need(example(FULL.filter(m => m.key.startsWith("codex/"))) === TAIL, `Example with only codex models mismatch`)
}

// 4. Ready sets: BALANCED match, provider preference, newest version, two differing server lists, missing model/level, changes().
{
  const fullSets = sets(FULL)
  need(fullSets.length === 3 && fullSets.map(s => s.id).join(",") === "balanced,best,saving", "sets() must return balanced, best, saving")
  const [bal, best, sav] = fullSets as [typeof fullSets[0], typeof fullSets[1], typeof fullSets[2]]

  // Balanced matches BALANCED (the five values from src/main.ts).
  sameJson(bal.models, Object.fromEntries(Object.entries(BALANCED).filter(([tier]) => tier !== "judge")), "Balanced must leave the Angel unchanged when Flash is unavailable")
  // Best uses strongest available (Fable) with max for Leader/Judge.
  need(best.models.leader === "claudeAgent/claude-fable-5-2:max" && best.models.judge === undefined, `Best leader/judge wrong: ${JSON.stringify(best.models)}`)
  // Saving uses light models for Party and Helpers while keeping Judge strong.
  need(sav.models.party === "antigravity/gemini-helium:low" && sav.models.helper === "claudeAgent/claude-haiku-5-5:low", `Saving party/helper wrong: ${JSON.stringify(sav.models)}`)
  need(sav.models.judge === undefined, `Saving must leave the Angel unchanged while Flash is unavailable: ${JSON.stringify(sav.models)}`)

  // Provider preference (claudeAgent over antigravity) and newest version wins.
  const versionList: Pickable[] = [
    mk("antigravity/claude-opus-5-6", "Claude Opus 5.6", "Anthropic", ["low", "medium", "high", "max"]),
    mk("claudeAgent/claude-opus-5-6", "Claude Opus 5.6", "Anthropic", ["low", "medium", "high", "max"]),
    mk("claudeAgent/claude-opus-5-10", "Claude Opus 5.10", "Anthropic", ["low", "medium", "high", "max"]),
    mk("claudeAgent/claude-haiku-5-5", "Claude Haiku 5.5", "Anthropic", ["low", "medium", "high"]),
  ]
  const verBal = sets(versionList)[0]!
  need(verBal.models.god === "claudeAgent/claude-opus-5-10:medium", `Newest claudeAgent version must win: ${verBal.models.god}`)

  // Two differing server lists:
  // List A: only Antigravity + OpenCode (Claude signed out, Codex absent).
  const listA: Pickable[] = FULL.map(m =>
    m.key.startsWith("claudeAgent/") || m.key.startsWith("codex/") || m.key === "antigravity/claude-opus-4-6"
      ? { ...m, servers: [{ id: "gamma", can: false, why: "not signed in" }] }
      : m,
  )
  // List B: only OpenCode (GLM-5.4 & GLM-5.3-Flash, levels none/low/high/max — NO "medium"!).
  const listB: Pickable[] = FULL.filter(m => m.key.startsWith("opencode/zai-coding-plan/"))

  const checkValid = (list: Pickable[], tag: string) => {
    const byKey = new Map(list.filter(isThere).map(m => [m.key, m]))
    for (const s of sets(list)) {
      for (const tier of TIERS) {
        const v = s.models[tier]
        if (!v) continue
        const idx = v.lastIndexOf(":")
        const k = idx > v.indexOf("/") ? v.slice(0, idx) : v
        const lvl = idx > v.indexOf("/") ? v.slice(idx + 1) : undefined
        const m = byKey.get(k)
        need(!!m, `${tag}/${s.id}/${tier} picked unavailable model ${v}`)
        if (lvl) need(m.levels.includes(lvl), `${tag}/${s.id}/${tier} picked unsupported level ${lvl} for ${k}`)
      }
    }
  }
  checkValid(FULL, "FULL")
  checkValid(listA, "listA")
  checkValid(listB, "listB")

  const setsA = sets(listA)
  need(setsA[0]!.models.god === "antigravity/gemini-4-neon:medium", `listA balanced god: ${setsA[0]!.models.god}`)
  need(setsA[1]!.models.leader === "antigravity/gemini-4-neon:xhigh", `listA best leader (no max -> nearest lower xhigh): ${setsA[1]!.models.leader}`)

  const setsB = sets(listB)
  // Missing level "medium" on GLM-5.4 (has none, low, high, max) -> nearest lower "low".
  need(setsB[0]!.models.god === "opencode/zai-coding-plan/glm-5.4:low", `listB balanced god missing medium -> low: ${setsB[0]!.models.god}`)
  need(setsB[0]!.models.leader === "opencode/zai-coding-plan/glm-5.4:high", `listB balanced leader: ${setsB[0]!.models.leader}`)
  need(setsB[0]!.models.helper === "opencode/zai-coding-plan/glm-5.3-flash:low", `listB balanced helper: ${setsB[0]!.models.helper}`)

  // Tier with nothing fitting (only high/max levels on a model, helper wants low -> left as it is).
  const highOnly: Pickable[] = [mk("claudeAgent/claude-haiku-5-5", "Claude Haiku 5.5", "Anthropic", ["high", "max"])]
  const highSets = sets(highOnly)
  need(highSets[0]!.models.helper === undefined, "helper must be left unset when no level <= low exists")
  const diffUnchanged = changes(BALANCED, highSets[0]!)
  need(diffUnchanged.length === 5 && diffUnchanged.every(d => d.same && d.to === d.from), `Unfitted set must leave all tiers unchanged: ${JSON.stringify(diffUnchanged)}`)

  // changes() shows exact diff before applying Best over BALANCED.
  const diffBest = changes(BALANCED, best)
  need(diffBest.length === 5 && diffBest.every(d => d.same === (d.tier === "judge")), `Best over BALANCED must preserve the Angel when Flash is unavailable: ${JSON.stringify(diffBest)}`)
  need(diffBest[1]!.tier === "leader" && diffBest[1]!.from === BALANCED.leader && diffBest[1]!.to === best.models.leader, "changes() leader entry wrong")
  const diffSame = changes(BALANCED, BALANCED)
  need(diffSame.every(d => d.same), "changes() against identical models must report same=true")
}

// 5. named() and missing() in English and Portuguese, without false hits.
{
  // English names, family names, keys, case-insensitivity.
  const en = "Use gemini neon for pages, OPUS for hard work, GLM-5.4 for scripts, and opencode/zai-coding-plan/glm-5.3-flash:low for quick drafts."
  sameJson(
    named(en, FULL).map(m => m.key),
    [
      "antigravity/gemini-4-neon",
      "claudeAgent/claude-opus-5-6",
      "opencode/zai-coding-plan/glm-5.4",
      "opencode/zai-coding-plan/glm-5.3-flash",
    ],
    "English named() mismatch",
  )

  // Specific older version named explicitly -> picks that version without duplicating newest family model.
  sameJson(
    named("Try Claude Opus 4.6 here.", FULL).map(m => m.key),
    ["antigravity/claude-opus-4-6"],
    "Explicit version name should match that exact version",
  )

  // Portuguese sentences: real models matched, standalone "sol"/"terra" ignored, GPT Sol/Terra matched.
  const pt = "O sol nasce cedo e a terra está molhada; a solução usa Gemini Neon para páginas, Claude Opus no planejamento, GPT-6.2 Sol e GPT Terra na revisão, e Haiku nas checagens."
  sameJson(
    named(pt, FULL).map(m => m.key),
    [
      "antigravity/gemini-4-neon",
      "claudeAgent/claude-opus-5-6",
      "codex/gpt-6.2-sol",
      "codex/gpt-6.1-terra",
      "claudeAgent/claude-haiku-5-5",
    ],
    "Portuguese named() mismatch",
  )

  // Words that only look like model names -> zero hits.
  const traps = "Our solution is fabulous, not neonatal or terrestrial; o sol aquece a terra e o terreno lunar, com solução para astronomy, opuses e sonneteer."
  sameJson(named(traps, FULL).map(m => m.key), [], "False-positive words must not match")

  // GLM Flash text when only GLM-5.4 exists must not falsely match GLM-5.4.
  const onlyGlm54 = FULL.filter(m => m.key === "opencode/zai-coding-plan/glm-5.4")
  sameJson(named("Use GLM-5.3-Flash for speed.", onlyGlm54).map(m => m.key), [], "GLM-5.3-Flash must not match non-flash GLM-5.4")

  // missing() compares without level and returns models with their default level.
  const miss = missing(
    example(FULL),
    FULL,
    ["claudeAgent/claude-opus-5-6:high", "claudeAgent/claude-haiku-5-5:max"],
  )
  sameJson(
    miss,
    ["antigravity/gemini-4-neon:high", "claudeAgent/claude-sonnet-5-6:medium"],
    "missing() mismatch",
  )

  // Models with can=false are not returned by named()/missing().
  const noNeon = FULL.map(m => m.key === "antigravity/gemini-4-neon" ? { ...m, servers: [{ id: "gamma", can: false }] } : m)
  sameJson(named("Use Neon and Opus.", noNeon).map(m => m.key), ["claudeAgent/claude-opus-5-6"], "Unavailable model must not be returned by named()")
}

// 6. modelHistory() and historyLine(): 9 vs 10 tasks, limit/server/merge retries, model changed in middle, missing data.
{
  const M = 60_000
  const T0 = Date.parse("2026-06-01T10:00:00Z")
  const at = (m: number) => T0 + m * M

  const mkQ = (id: string, n: number, events: Happened[], project = "p1"): Quest => ({
    id, n, project, title: `Q${n}`, goal: "g", state: "delivered", round: 1, at: at(0), ended: at(60), events,
  })
  const mkT = (quest: string, n: number, over: Partial<Task> = {}): Task => ({
    id: `${quest}-${n}`, quest, n, title: `T${n}`, brief: "b", role: "builder", after: [], state: "done", tries: 1, ...over,
  })

  // Helper to build N simple finished builder tasks for a model.
  const makeBatch = (count: number, model: string, mins: number[], faultAt: Set<number> = new Set()) => {
    const quests: Quest[] = []
    const tasks: Task[] = []
    for (let i = 0; i < count; i++) {
      const n = i + 1
      const dur = mins[i] ?? 12
      const events: Happened[] = faultAt.has(n)
        ? [
          { at: at(0), what: "begun", n: 1, server: "gamma", model },
          { at: at(dur / 2), what: "again", n: 1, server: "gamma", model, cause: "fault", why: "Tests failed." },
          { at: at(dur / 2 + 1), what: "begun", n: 1, server: "gamma", model },
          { at: at(dur + 1), what: "done", n: 1, server: "gamma" },
        ]
        : [
          { at: at(0), what: "begun", n: 1, server: "gamma", model },
          { at: at(dur), what: "done", n: 1, server: "gamma" },
        ]
      quests.push(mkQ(`q-${n}`, n, events))
      tasks.push(mkT(`q-${n}`, 1, { tries: faultAt.has(n) ? 2 : 1 }))
    }
    return { quests, tasks }
  }

  // 9 tasks: enough=false, historyLine=undefined.
  const nine = makeBatch(9, "antigravity/gemini-4-neon:high", Array(9).fill(12))
  const h9 = modelHistory(nine.quests, nine.tasks, "p1")
  const s9 = h9["antigravity/gemini-4-neon"]
  need(!!s9 && s9.tasks === 9 && s9.firstTry === 9 && s9.enough === false, `9 tasks wrong: ${JSON.stringify(s9)}`)
  need(historyLine(s9) === undefined, "9 tasks must give undefined historyLine")
  need(MIN_TASKS === 10, "MIN_TASKS must be 10")

  // 10 tasks: enough=true, exact sentence, no percentages.
  const ten = makeBatch(10, "antigravity/gemini-4-neon:high", [10, 10, 11, 12, 12, 12, 13, 14, 15, 20], new Set([3]))
  // Add a second level (:medium) on task 10 to verify levels are grouped together.
  ten.quests[9]!.events![0]!.model = "antigravity/gemini-4-neon:medium"
  const h10 = modelHistory(ten.quests, ten.tasks, "p1")
  const s10 = h10["antigravity/gemini-4-neon"]
  need(!!s10 && s10.tasks === 10 && s10.firstTry === 9 && s10.medianMinutes === 12 && s10.enough === true, `10 tasks wrong: ${JSON.stringify(s10)}`)
  const line10 = historyLine(s10)
  need(line10 === "In this workspace 9 of 10 tasks passed at the first try, about 12 minutes each.", `Unexpected 10-task line: ${line10}`)
  need(!line10.includes("%"), "historyLine must never contain percentages")

  // 16 tasks (14 passed at first try, median 12m): matches prompt example verbatim.
  const sixteen = makeBatch(16, "antigravity/gemini-4-neon:high", Array(16).fill(12), new Set([4, 11]))
  const h16 = modelHistory(sixteen.quests, sixteen.tasks, "p1")
  need(
    historyLine(h16["antigravity/gemini-4-neon"]) === "In this workspace 14 of 16 tasks passed at the first try, about 12 minutes each.",
    `Unexpected 16-task line: ${historyLine(h16["antigravity/gemini-4-neon"])}`,
  )

  // Second try after a limit, lost server, or merge conflict: NOT counted against the model!
  // Also tests legacy inferred cause, helper check fault attribution, planned vs actual,
  // model changed in the middle (both after limit and after fault), roles, and missing model/times.
  const complexQuests: Quest[] = [
    // Task 1: limit hit on opus, then opus runs again and passes -> counts as passed at first try for opus (10m).
    mkQ("c1", 1, [
      { at: at(0), what: "begun", n: 1, server: "gamma", model: "claudeAgent/claude-opus-5-6:high" },
      { at: at(3), what: "lost", who: "task", n: 1, server: "gamma", model: "claudeAgent/claude-opus-5-6:high", cause: "limit", why: "Reached limit." },
      { at: at(8), what: "begun", n: 1, server: "gamma", model: "claudeAgent/claude-opus-5-6:high" },
      { at: at(18), what: "done", n: 1, server: "gamma" },
    ]),
    // Task 2: merge conflict + lost server (legacy inferred why) on opus -> still first try (8m).
    mkQ("c2", 2, [
      { at: at(0), what: "begun", n: 1, server: "gamma", model: "claudeAgent/claude-opus-5-6:medium" },
      { at: at(4), what: "again", n: 1, server: "gamma", model: "claudeAgent/claude-opus-5-6:medium", why: "Your branch does not merge with origin/ichor/q2." },
      { at: at(5), what: "begun", n: 1, server: "gamma", model: "claudeAgent/claude-opus-5-6:medium" },
      { at: at(7), what: "again", n: 1, server: "gamma", model: "claudeAgent/claude-opus-5-6:medium", why: "gamma did not answer for three minutes." },
      { at: at(8), what: "begun", n: 1, server: "delta", model: "claudeAgent/claude-opus-5-6:medium" },
      { at: at(16), what: "done", n: 1, server: "delta" },
    ]),
    // Task 3: model changed in the middle after a limit (opus hits limit -> neon takes over and finishes in 14m).
    // Opus must not be penalized; neon gets 1 task / 1 firstTry / 14m. Planned model (sonnet) must be ignored.
    mkQ("c3", 3, [
      { at: at(0), what: "begun", n: 1, server: "gamma", model: "claudeAgent/claude-opus-5-6:medium" },
      { at: at(2), what: "lost", who: "task", n: 1, server: "gamma", model: "claudeAgent/claude-opus-5-6:medium", cause: "limit" },
      { at: at(3), what: "begun", n: 1, server: "delta", model: "antigravity/gemini-4-neon:high" },
      { at: at(17), what: "done", n: 1, server: "delta" },
    ]),
    // Task 4: model changed in the middle after a real fault (neon fails -> opus takes over and finishes in 12m).
    // Neon gets 1 task / 0 firstTry (6m); opus finishes the rescue without a first try.
    mkQ("c4", 4, [
      { at: at(0), what: "begun", n: 1, server: "gamma", model: "antigravity/gemini-4-neon:high" },
      { at: at(6), what: "again", n: 1, server: "gamma", model: "antigravity/gemini-4-neon:high", cause: "fault", why: "Broken build." },
      { at: at(7), what: "begun", n: 1, server: "delta", model: "claudeAgent/claude-opus-5-6:high" },
      { at: at(19), what: "done", n: 1, server: "delta" },
    ]),
    // Task 5: helper check rejects builder (check=haiku fails neon's work -> neon retries and finishes).
    // Fault must count for neon (not haiku!), and haiku must not appear in builder/repair history.
    mkQ("c5", 5, [
      { at: at(0), what: "begun", n: 1, server: "gamma", model: "antigravity/gemini-4-neon:high" },
      { at: at(5), what: "check", n: 1, server: "delta", model: "claudeAgent/claude-haiku-5-5:low" },
      { at: at(7), what: "again", n: 1, server: "delta", model: "claudeAgent/claude-haiku-5-5:low", cause: "fault", why: "Check failed." },
      { at: at(8), what: "begun", n: 1, server: "gamma", model: "antigravity/gemini-4-neon:high" },
      { at: at(13), what: "check", n: 1, server: "delta", model: "claudeAgent/claude-haiku-5-5:low" },
      { at: at(14), what: "done", n: 1, server: "gamma" },
    ]),
    // Task 6: repair task (included), scout & tester (excluded), running task (excluded), missing model/times (excluded).
    mkQ("c6", 6, [
      { at: at(0), what: "begun", n: 1, server: "gamma", model: "claudeAgent/claude-sonnet-5-6:medium" },
      { at: at(9), what: "done", n: 1, server: "gamma" },
      { at: at(0), what: "begun", n: 2, server: "gamma", model: "claudeAgent/claude-haiku-5-5:low" },
      { at: at(2), what: "done", n: 2, server: "gamma" },
      { at: at(0), what: "begun", n: 3, server: "gamma", model: "claudeAgent/claude-haiku-5-5:low" },
      { at: at(4), what: "done", n: 3, server: "gamma" },
      { at: at(0), what: "begun", n: 4, server: "gamma" }, // missing model
      { at: at(5), what: "done", n: 4, server: "gamma" },
      { at: at(0), what: "begun", n: 5, server: "gamma", model: "claudeAgent/claude-sonnet-5-6:medium" }, // no done event (missing time)
      { at: at(0), what: "begun", n: 6, server: "gamma", model: "claudeAgent/claude-sonnet-5-6:medium" }, // still running
    ]),
    // Quest in another workspace p2: must be excluded when filtering by p1.
    mkQ("c7", 7, [
      { at: at(0), what: "begun", n: 1, server: "gamma", model: "claudeAgent/claude-sonnet-5-6:medium" },
      { at: at(5), what: "done", n: 1, server: "gamma" },
    ], "p2"),
  ]
  const complexTasks: Task[] = [
    mkT("c1", 1, { tries: 1 }),
    mkT("c2", 1, { tries: 3 }),
    mkT("c3", 1, { model: "claudeAgent/claude-sonnet-5-6:medium", tries: 1 }),
    mkT("c4", 1, { tries: 2 }),
    mkT("c5", 1, { tries: 2 }),
    mkT("c6", 1, { role: "repair" }),
    mkT("c6", 2, { role: "scout" }),
    mkT("c6", 3, { role: "tester" }),
    mkT("c6", 4, { role: "builder", model: "claudeAgent/claude-sonnet-5-6:medium" }), // planned only, no actual model
    mkT("c6", 5, { role: "builder" }), // missing end time
    mkT("c6", 6, { role: "builder", state: "running" }),
    mkT("c7", 1, { role: "builder" }),
  ]

  const hc = modelHistory(complexQuests, complexTasks, "p1")
  const opus = hc["claudeAgent/claude-opus-5-6"]
  const neon = hc["antigravity/gemini-4-neon"]
  const sonnet = hc["claudeAgent/claude-sonnet-5-6"]
  const haiku = hc["claudeAgent/claude-haiku-5-5"]

  // Opus: c1 (10m, 1st), c2 (8m, 1st), c4 rescue excluded -> 2 tasks, 2 firstTry, median 9m.
  need(!!opus && opus.tasks === 2 && opus.firstTry === 2 && opus.medianMinutes === 9, `Opus complex stats wrong: ${JSON.stringify(opus)}`)
  // Neon: c3 (14m, 1st), c4 fault (6m, not 1st), c5 check-fault+retry (5+5=10m, not 1st) -> 3 tasks, 1 firstTry, median 10m.
  need(!!neon && neon.tasks === 3 && neon.firstTry === 1 && neon.medianMinutes === 10, `Neon complex stats wrong: ${JSON.stringify(neon)}`)
  // Sonnet: only c6 repair task (9m, 1st). Planned c3/c6-4, missing-time c6-5, running c6-6, and p2 c7 all excluded.
  need(!!sonnet && sonnet.tasks === 1 && sonnet.firstTry === 1 && sonnet.medianMinutes === 9, `Sonnet complex stats wrong: ${JSON.stringify(sonnet)}`)
  // Haiku: scout/tester/check excluded -> undefined.
  need(haiku === undefined, `Haiku must not appear in builder/repair history: ${JSON.stringify(haiku)}`)
}

// 7. Purity & wording check: no store, no fetch, no mention of T3 Code in the three pure modules.
{
  const root = join(import.meta.dir, "../..")
  for (const rel of ["src/model-words.ts", "src/model-sets.ts", "src/model-history.ts"]) {
    const src = readFileSync(join(root, rel), "utf8")
    need(!/\bfetch\s*\(/.test(src), `${rel} must not call fetch`)
    need(!/from\s+["']\.\/store/.test(src), `${rel} must not import store`)
    need(!/t3\s*code/i.test(src), `${rel} must not mention T3 Code`)
  }
}

console.log("All model-words, model-sets, and model-history checks passed.")
