/**
 * Checks for src/web/model-rail.ts:
 * maker marks, rail ordering and counts, HOME and maker lists, start rail selection,
 * ranked search across all makers, empty list, unavailable-only makers, and input immutability.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  findModels,
  HOME,
  listFor,
  markOf,
  railOf,
  startRail,
  type RailEntry,
} from "../../src/web/model-rail.ts"
import type { CatalogModel } from "../../src/web/models.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function sameJson(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${what}:\n  expected: ${b}\n  actual:   ${a}`)
}

const mk = (
  key: string,
  name: string,
  maker: string,
  opts: { star?: boolean; can?: boolean; levels?: string[]; level?: string } = {},
): CatalogModel => ({
  key,
  name,
  maker,
  levels: opts.levels ?? ["low", "medium", "high"],
  ...(opts.level ? { level: opts.level } : {}),
  servers: [opts.can === false ? { id: "gamma", can: false, why: "Not signed in" } : { id: "gamma", can: true }],
  star: !!opts.star,
})

// Nine models across five makers: one unavailable (Z.ai), two starred (Opus, Neon).
const MODELS: CatalogModel[] = [
  mk("claudeAgent/claude-sonnet-5-6", "Claude Sonnet 5.6", "Anthropic"),
  mk("claudeAgent/claude-opus-5-6", "Claude Opus 5.6", "Anthropic", { star: true }),
  mk("claudeAgent/claude-haiku-5-5", "Claude Haiku 5.5", "Anthropic"),
  mk("antigravity/gemini-4-hydrogen", "Gemini Hydrogen", "Google"),
  mk("antigravity/gemini-4-neon", "Gemini Neon", "Google", { star: true }),
  mk("codex/gpt-6.3-astra", "GPT-6.3 Astra", "OpenAI"),
  mk("codex/gpt-6.2-sol", "GPT-6.2 Sol", "OpenAI"),
  mk("opencode/opencode-go/deepseek-v4-pro", "DeepSeek V4 Pro", "DeepSeek"),
  mk("opencode/zai-coding-plan/glm-5.4", "GLM-5.4", "Z.ai", { can: false }),
]

const modelsBefore = JSON.stringify(MODELS)

// 1. HOME constant and markOf rules.
{
  need(HOME === "home", `HOME must be 'home', got ${HOME}`)
  need(markOf("Anthropic") === "A", `Anthropic -> ${markOf("Anthropic")}`)
  need(markOf("Google") === "G", `Google -> ${markOf("Google")}`)
  need(markOf("OpenAI") === "O", `OpenAI -> ${markOf("OpenAI")}`)
  need(markOf("Z.ai") === "Z", `Z.ai -> ${markOf("Z.ai")}`)
  need(markOf("DeepSeek") === "D", `DeepSeek -> ${markOf("DeepSeek")}`)
  need(markOf("OpenCode") === "OC", `OpenCode -> ${markOf("OpenCode")}`)
  need(markOf("Mistral") === "Mi", `Mistral -> ${markOf("Mistral")}`)
  need(markOf("mistral") === "Mi", `mistral -> ${markOf("mistral")}`)
  need(markOf("cohere") === "Co", `cohere -> ${markOf("cohere")}`)
  need(markOf("x") === "X", `single letter -> ${markOf("x")}`)
  need(markOf("") === "?", `empty -> ${markOf("")}`)
  need(markOf("   ") === "?", `spaces -> ${markOf("   ")}`)
}

// 2. railOf: HOME first, makers sorted by name with off makers last, empty list, unavailable-only maker earlier alphabetically.
{
  const expected: RailEntry[] = [
    { id: HOME, title: "Favourites", mark: "", count: 2, off: false },
    { id: "maker-Anthropic", title: "Anthropic", mark: "A", count: 3, off: false },
    { id: "maker-DeepSeek", title: "DeepSeek", mark: "D", count: 1, off: false },
    { id: "maker-Google", title: "Google", mark: "G", count: 2, off: false },
    { id: "maker-OpenAI", title: "OpenAI", mark: "O", count: 2, off: false },
    { id: "maker-Z.ai", title: "Z.ai", mark: "Z", count: 0, off: true },
  ]
  sameJson(railOf(MODELS), expected, "railOf on 9-model catalog")

  sameJson(
    railOf([]),
    [{ id: HOME, title: "Favourites", mark: "", count: 0, off: false }],
    "railOf on empty list",
  )

  // Maker alphabetically first but all unavailable must still appear last, and unavailable stars do not count on HOME.
  const offFirst = [
    mk("claudeAgent/claude-opus-5-6", "Claude Opus 5.6", "Anthropic", { star: true, can: false }),
    mk("antigravity/gemini-4-neon", "Gemini Neon", "Google", { star: false, can: true }),
    mk("opencode/zai-coding-plan/glm-5.4", "GLM-5.4", "Z.ai", { can: false }),
  ]
  sameJson(
    railOf(offFirst),
    [
      { id: HOME, title: "Favourites", mark: "", count: 0, off: false },
      { id: "maker-Google", title: "Google", mark: "G", count: 1, off: false },
      { id: "maker-Anthropic", title: "Anthropic", mark: "A", count: 0, off: true },
      { id: "maker-Z.ai", title: "Z.ai", mark: "Z", count: 0, off: true },
    ],
    "railOf puts off makers last even when alphabetically first",
  )
}

// 3. listFor with HOME: in-use order, dedupe by key without level, skip unavailable, remaining favourites by maker then name, no duplicates, custom firstTitle, empty groups omitted.
{
  const inUse = [
    "codex/gpt-6.2-sol:high",
    "claudeAgent/claude-opus-5-6:max",
    "codex/gpt-6.2-sol:low",
    "opencode/zai-coding-plan/glm-5.4:high",
    "unknown/not-in-list:medium",
  ]
  const inUseBefore = JSON.stringify(inUse)

  const homeGroups = listFor(MODELS, HOME, inUse)
  need(homeGroups.length === 2, `Expected 2 HOME groups, got ${homeGroups.length}`)
  need(homeGroups[0]!.id === "in-use" && homeGroups[0]!.title === "In use", `First group header wrong: ${JSON.stringify(homeGroups[0])}`)
  sameJson(
    homeGroups[0]!.items.map(m => m.key),
    ["codex/gpt-6.2-sol", "claudeAgent/claude-opus-5-6"],
    "HOME in-use order and dedupe",
  )
  need(homeGroups[1]!.id === "favourites" && homeGroups[1]!.title === "Favourites", `Second group header wrong: ${JSON.stringify(homeGroups[1])}`)
  sameJson(
    homeGroups[1]!.items.map(m => m.key),
    ["antigravity/gemini-4-neon"],
    "HOME favourites excludes model already shown in in-use",
  )

  // Custom firstTitle.
  const customGroups = listFor(MODELS, HOME, ["codex/gpt-6.3-astra:medium"], "Selected")
  need(customGroups[0]!.title === "Selected", `Custom firstTitle wrong: ${customGroups[0]!.title}`)

  // No in-use values: only Favourites group, sorted by maker then name.
  const favOnly = listFor(MODELS, HOME, [])
  need(favOnly.length === 1 && favOnly[0]!.id === "favourites", `Expected only favourites group: ${JSON.stringify(favOnly)}`)
  sameJson(
    favOnly[0]!.items.map(m => m.key),
    ["claudeAgent/claude-opus-5-6", "antigravity/gemini-4-neon"],
    "HOME favourites sorted by maker then name",
  )

  // Both groups empty -> [].
  const noStars = MODELS.map(m => ({ ...m, star: false }))
  sameJson(listFor(noStars, HOME, []), [], "HOME with no in-use and no stars must be []")
  sameJson(listFor([], HOME, inUse), [], "HOME on empty list must be []")

  need(JSON.stringify(inUse) === inUseBefore, "inUseValues array must not be mutated")
}

// 4. listFor with maker-X: all available (starred first, then name, including in-use), plus unavailable group, unavailable-only maker, unknown rail.
{
  // Anthropic has 3 available models (Opus starred, Haiku and Sonnet unstarred). Even if Opus is in-use, it stays here.
  const anthro = listFor(MODELS, "maker-Anthropic", ["claudeAgent/claude-opus-5-6:high"])
  need(anthro.length === 1, `Expected 1 Anthropic group, got ${anthro.length}`)
  need(anthro[0]!.id === "maker-Anthropic" && anthro[0]!.title === "Anthropic" && !anthro[0]!.unavailable, "Anthropic group metadata wrong")
  sameJson(
    anthro[0]!.items.map(m => m.key),
    [
      "claudeAgent/claude-opus-5-6",
      "claudeAgent/claude-haiku-5-5",
      "claudeAgent/claude-sonnet-5-6",
    ],
    "maker-Anthropic puts starred first then alphabetical by name",
  )

  // Maker with ONLY unavailable models (Z.ai): only unavailable group.
  const zai = listFor(MODELS, "maker-Z.ai", [])
  need(zai.length === 1, `Expected 1 unavailable group for Z.ai, got ${zai.length}`)
  need(zai[0]!.id === "unavailable" && zai[0]!.title === "Unavailable" && zai[0]!.unavailable === true, `Z.ai group metadata wrong: ${JSON.stringify(zai[0])}`)
  sameJson(zai[0]!.items.map(m => m.key), ["opencode/zai-coding-plan/glm-5.4"], "Z.ai unavailable items")

  // Maker with BOTH available and unavailable models.
  const mixed = [
    ...MODELS,
    mk("claudeAgent/claude-fable-5-2", "Claude Fable 5.2", "Anthropic", { can: false }),
  ]
  const anthroMixed = listFor(mixed, "maker-Anthropic", [])
  need(anthroMixed.length === 2, `Expected 2 groups for mixed Anthropic, got ${anthroMixed.length}`)
  need(anthroMixed[0]!.id === "maker-Anthropic" && anthroMixed[0]!.items.length === 3, "Mixed available group wrong")
  need(anthroMixed[1]!.id === "unavailable" && anthroMixed[1]!.unavailable === true, "Mixed unavailable group wrong")
  sameJson(anthroMixed[1]!.items.map(m => m.key), ["claudeAgent/claude-fable-5-2"], "Mixed unavailable item wrong")

  // Unknown rail ids give [].
  sameJson(listFor(MODELS, "maker-NoSuchMaker", []), [], "Unknown maker rail must give []")
  sameJson(listFor(MODELS, "something-else", []), [], "Unknown rail id must give []")
  sameJson(listFor(MODELS, "", []), [], "Empty rail id must give []")
}

// 5. startRail: HOME when HOME has rows, else first non-off maker, else HOME.
{
  // Has starred models -> HOME even with empty inUseValues.
  need(startRail(MODELS, []) === HOME, "startRail must be HOME when starred available models exist")

  // No starred models, but has an available in-use model -> HOME.
  const noStars = MODELS.map(m => ({ ...m, star: false }))
  need(startRail(noStars, ["codex/gpt-6.3-astra:high"]) === HOME, "startRail must be HOME when available in-use model exists")

  // No starred models and no available in-use models -> first non-off maker (Anthropic).
  need(
    startRail(noStars, ["opencode/zai-coding-plan/glm-5.4:high"]) === "maker-Anthropic",
    `startRail should fall back to first non-off maker, got ${startRail(noStars, ["opencode/zai-coding-plan/glm-5.4:high"])}`,
  )

  // First maker alphabetically is off -> skips to first non-off maker (Google).
  const offFirst = [
    mk("claudeAgent/claude-opus-5-6", "Claude Opus 5.6", "Anthropic", { star: true, can: false }),
    mk("antigravity/gemini-4-neon", "Gemini Neon", "Google", { star: false, can: true }),
  ]
  need(startRail(offFirst, []) === "maker-Google", `startRail must skip off maker, got ${startRail(offFirst, [])}`)

  // All models unavailable or empty list -> HOME.
  const allOff = MODELS.map(m => ({ ...m, servers: [{ id: "gamma", can: false, why: "Offline" }] }))
  need(startRail(allOff, ["claudeAgent/claude-opus-5-6"]) === HOME, "startRail with all unavailable must return HOME")
  need(startRail([], []) === HOME, "startRail on empty list must return HOME")
}

// 6. findModels: empty query, multi-word search, availability > name prefix > word prefix > rest, starred > name within each step.
{
  sameJson(findModels(MODELS, ""), [], "Empty query must give []")
  sameJson(findModels(MODELS, "   \t  "), [], "Whitespace query must give []")

  // Multi-word query across maker + model word.
  sameJson(
    findModels(MODELS, "anthropic sonnet").map(m => m.key),
    ["claudeAgent/claude-sonnet-5-6"],
    "Multi-word query matching maker and name",
  )

  // Matches unavailable models too (GLM-5.4).
  sameJson(
    findModels(MODELS, "glm").map(m => m.key),
    ["opencode/zai-coding-plan/glm-5.4"],
    "Search must include unavailable models",
  )

  // Full ranking order check for query "pro":
  // Tier 0 (avail + name starts with "pro"): Pro Beta (star) before Pro Alpha (no star)
  // Tier 1 (avail + word starts with "pro"): DeepSeek V4 Pro (star) before Alpha Pro (no star)
  // Tier 2 (avail + rest: mid-word / maker): Micropro (star) before Appro (no star)
  // Tier 3 (unavail + name starts with "pro"): Pro Gamma (star)
  // Tier 4 (unavail + word starts with "pro"): Beta Pro (no star)
  const rankPool: CatalogModel[] = [
    mk("x/beta-pro", "Beta Pro", "Other", { can: false }),
    mk("x/appro", "Appro", "Other"),
    mk("x/alpha-pro", "Alpha Pro", "Other"),
    mk("x/pro-alpha", "Pro Alpha", "Other"),
    mk("x/pro-gamma", "Pro Gamma", "Other", { star: true, can: false }),
    mk("x/micropro", "Micropro", "Other", { star: true }),
    mk("opencode/opencode-go/deepseek-v4-pro", "DeepSeek V4 Pro", "DeepSeek", { star: true }),
    mk("x/pro-beta", "Pro Beta", "Other", { star: true }),
  ]
  const rankPoolBefore = JSON.stringify(rankPool)
  sameJson(
    findModels(rankPool, "pro").map(m => m.name),
    [
      "Pro Beta",
      "Pro Alpha",
      "DeepSeek V4 Pro",
      "Alpha Pro",
      "Micropro",
      "Appro",
      "Pro Gamma",
      "Beta Pro",
    ],
    "findModels ranking order",
  )
  need(JSON.stringify(rankPool) === rankPoolBefore, "findModels must not mutate input array")

  // Prefix tie-breaking on the 9-model catalog: "claude" matches all 3 Anthropic models at rank 0 -> Opus (star), Haiku, Sonnet.
  sameJson(
    findModels(MODELS, "claude").map(m => m.key),
    [
      "claudeAgent/claude-opus-5-6",
      "claudeAgent/claude-haiku-5-5",
      "claudeAgent/claude-sonnet-5-6",
    ],
    "findModels starred first then name inside same rank",
  )
}

// 7. Input immutability and no mention of other products in src/web/model-rail.ts.
{
  need(JSON.stringify(MODELS) === modelsBefore, "MODELS array must never be mutated")
  const root = join(import.meta.dir, "../..")
  const src = readFileSync(join(root, "src/web/model-rail.ts"), "utf8")
  need(!/t3\s*code/i.test(src), "src/web/model-rail.ts must not mention other products")
}

console.log("All model-rail checks passed.")
