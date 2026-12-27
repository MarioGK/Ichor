/** Pure model list types and helpers, shared between the server and the page. */

import { GOD_HOME } from "./server-role.ts"

export type ModelServer = {
  id: string
  can: boolean
  /** True only when that provider on that server actually returned the model; false for synthetic disabled-provider rows. */
  listed?: boolean
  /** Levels reported by this server for this model, when listed. */
  levels?: string[]
  /** Default level reported by this server for this model, when listed. */
  level?: string
  why?: string
  until?: number
}

export type ModelSound = {
  way: "sound" | "words"
  why: string
  maker?: boolean
  t3?: boolean
  real?: string
  at?: number
  ms?: number
}

export type Model = {
  /** "provider/id" */
  key: string
  name: string
  maker: string
  levels: string[]
  /** Default level, when the server names one. */
  level?: string
  servers: ModelServer[]
  star: boolean
  sound?: ModelSound
}

export type ServerCatalog = {
  id: string
  at: number
  /** Last successful read time for this server, carried across failed refreshes and cache reloads. */
  goodAt?: number
  ok: boolean
  more: number
  why?: string
}

export type ModelList = {
  at: number
  models: Model[]
  /** Owner-only Flash accounts omitted from the ordinary picker. */
  routineRoutes?: Model[]
  servers: ServerCatalog[]
}

/** A failed initial read supplies no evidence. A later failure retains the last good catalog. */
export function hasAngelCatalog(list: Pick<ModelList, "servers">): boolean {
  return list.servers.some(s => s.id === GOD_HOME && (s.ok || !!s.goodAt))
}

export function angelRoute(model: string) {
  const { provider, id } = splitModel(model)
  return modelRouteAllowed(model) && (makerOf(provider, id).toLowerCase() !== "deepseek" || isFlash(model))
}

/** A worker listing alone cannot qualify an Angel model on beta. */
export function angelAvailable(list: Pick<ModelList, "servers" | "models">, model: string): boolean {
  if (!angelRoute(model)) return false
  const { key } = splitModel(model)
  return !hasAngelCatalog(list) || list.models.some(m => m.key === key && m.servers.some(s => s.id === GOD_HOME && s.can && s.listed !== false))
}

/** How long a successful server catalog read is considered fresh (30 minutes). */
export const CATALOG_FRESH_MS = 30 * 60_000

/** Same shape that `model` in main.ts accepts (without or with `:level`). */
export const MODEL_KEY_RE = /^(?=.{3,120}$)[\w.-]+\/[\w./[\]-]+$/
export const MODEL_SPEC_RE = /^(?=.{3,120}$)[\w.-]+\/[\w./[\]-]+(:[\w-]+)?$/
export const LEVEL_RE = /^[\w-]+$/

export const LEVEL_OPTION_IDS = ["effort", "thought_level", "variant", "reasoningEffort"] as const
export type LevelOptionId = (typeof LEVEL_OPTION_IDS)[number]

const PROVIDER_OPTION: Record<string, LevelOptionId> = {
  claudeAgent: "effort",
  antigravity: "thought_level",
  opencode: "variant",
  codex: "reasoningEffort",
}

/** Default level option id for a provider when the catalog has no entry for the model. */
export function defaultOptionId(provider: string): LevelOptionId {
  return PROVIDER_OPTION[provider] ?? "effort"
}

/** Exact OpenCode route. Direct DeepSeek and OpenCode without CLI Proxy are different accounts. */
export const FLASH_ANGEL = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"
export const API_FLASH = "opencode/cliproxyapi/opencode-go/deepseek-v4.1-flash"
export const OPEN_CODE_FLASH = "opencode/opencode-go/deepseek-v4.1-flash"

export function isFlash(model: string): boolean {
  return !!model && GO_FLASH_ROUTES.includes(splitModel(model).key)
}

const GO_FLASH_ROUTES = [FLASH_ANGEL, OPEN_CODE_FLASH, API_FLASH]
export const OPEN_CODE_GLM = "opencode/zai-coding-plan/glm-5.4"
export const GLM_53_FAST = "opencode/cliproxy/opencode-go/glm-5.3-fast"
export const OPEN_CODE_CHOICE = "OpenCode offers DeepSeek V4.1 Flash and GLM 5.3 Fast through OpenCode Go and GLM 5.4 through Z.ai Coding Plan."

/** This is a model selection policy. A thinking level does not change the provider route. */
export function modelRouteAllowed(value: string): boolean {
  const { provider, key } = splitModel(value)
  // Rental Codex clients also list the proxy's Go catalog. Those aliases
  // bypass the chosen account and duplicate Flash in provider searches.
  if (/^codex\/opencode-go\//i.test(key)) return false
  return provider.toLowerCase() !== "opencode" || key === OPEN_CODE_GLM || key === GLM_53_FAST || GO_FLASH_ROUTES.includes(key)
}

/** Prefer CLI Proxy for Go Flash when available. Keep each account's limits and servers separate. */
export function modelChoices<T extends { key: string; servers: readonly { can: boolean }[] }>(models: readonly T[]): T[] {
  const routes = GO_FLASH_ROUTES.map(key => models.find(m => m.key === key))
  const flash = routes.find(m => m?.servers.some(s => s.can)) ?? routes.find(Boolean)
  return models.filter(m => modelRouteAllowed(m.key) && (!GO_FLASH_ROUTES.includes(m.key) || m === flash))
}

export const validModelKey = (key: string) => MODEL_KEY_RE.test(key)

/** Splits "provider/id:level" into its parts. Model ids may contain "/". */
export function splitModel(text: string): { key: string; provider: string; id: string; level?: string } {
  const colon = text.indexOf(":")
  const key = colon < 0 ? text : text.slice(0, colon)
  const level = colon < 0 ? undefined : text.slice(colon + 1) || undefined
  const slash = key.indexOf("/")
  const provider = slash < 0 ? "" : key.slice(0, slash)
  const id = slash < 0 ? key : key.slice(slash + 1)
  return { key, provider, id, level }
}

const LEVEL_ORDER = ["none", "minimal", "auto", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const
const levelRank = (level: string) => LEVEL_ORDER.indexOf(level.toLowerCase() as (typeof LEVEL_ORDER)[number])

/**
 * Resolves a requested level against the levels a model supports.
 * - No requested level -> undefined (send no option).
 * - `levels === undefined` (model not in catalog) -> keep `wanted` as typed.
 * - `levels.length === 0` (known model with no levels) -> undefined (send no option).
 * - Unsupported level -> nearest lower level the model has, else its lowest.
 */
export function pickLevel(wanted: string | undefined, levels: readonly string[] | undefined): string | undefined {
  if (!wanted) return undefined
  if (levels === undefined) return wanted
  if (!levels.length) return undefined
  if (levels.includes(wanted)) return wanted
  const wantRank = levelRank(wanted)
  if (wantRank >= 0) {
    let best: string | undefined
    let bestRank = -1
    for (const lv of levels) {
      const r = levelRank(lv)
      if (r >= 0 && r < wantRank && r > bestRank) {
        best = lv
        bestRank = r
      }
    }
    if (best !== undefined) return best
  }
  let lowest = levels[0]!
  let lowRank = levelRank(lowest)
  for (const lv of levels.slice(1)) {
    const r = levelRank(lv)
    if (r >= 0 && (lowRank < 0 || r < lowRank)) {
      lowest = lv
      lowRank = r
    }
  }
  return lowest
}

export type RawOption = { id?: unknown; values?: unknown; default?: unknown }

/** Picks the first recognized level option and strips `t3:default`. */
export function extractLevelOption(options: readonly RawOption[] | undefined): { optionId?: LevelOptionId; levels: string[]; level?: string } {
  if (!Array.isArray(options)) return { levels: [] }
  for (const opt of options) {
    if (!opt || typeof opt !== "object" || typeof opt.id !== "string") continue
    if (!(LEVEL_OPTION_IDS as readonly string[]).includes(opt.id)) continue
    const optionId = opt.id as LevelOptionId
    const seen = new Set<string>()
    const levels: string[] = []
    if (Array.isArray(opt.values)) {
      for (const v of opt.values) {
        if (typeof v !== "string" || v === "t3:default" || !LEVEL_RE.test(v) || seen.has(v)) continue
        seen.add(v)
        levels.push(v)
      }
    }
    const rawDefault = typeof opt.default === "string" && opt.default !== "t3:default" ? opt.default : undefined
    const level = rawDefault && levels.includes(rawDefault) ? rawDefault : undefined
    return { optionId, levels, level }
  }
  return { levels: [] }
}

const BRAND_WORD: Record<string, string> = {
  gpt: "GPT",
  glm: "GLM",
  deepseek: "DeepSeek",
  minimax: "MiniMax",
  claude: "Claude",
  gemini: "Gemini",
  kimi: "Kimi",
  qwen: "Qwen",
  llama: "Llama",
  mistral: "Mistral",
  grok: "Grok",
  o1: "o1",
  o3: "o3",
  o4: "o4",
}

function isSlugLike(text: string, id: string, bare: string): boolean {
  const t = text.trim()
  if (!t) return true
  const low = t.toLowerCase()
  if (low === id.toLowerCase() || low === bare.toLowerCase()) return true
  return !/\s/.test(t) && /^[a-z0-9._/-]+$/.test(t)
}

/** Human-readable model name from a label, or generated from the id when missing or slug-like. */
export function humanName(id: string, label?: string): string {
  const bare = id.split("/").at(-1) ?? id
  if (typeof label === "string" && !isSlugLike(label, id, bare)) return label.trim()
  const parts = bare.split(/[-_]+/).filter(Boolean)
  const out: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const tok = parts[i]!
    const low = tok.toLowerCase()
    const next = parts[i + 1]
    if ((low === "gpt" || low === "glm") && next && /^\d+(?:\.\d+)*$/.test(next)) {
      out.push(`${low.toUpperCase()}-${next}`)
      i++
      continue
    }
    if (/^\d{1,2}$/.test(tok) && next && /^\d{1,2}$/.test(next) && out.length > 0) {
      out.push(`${tok}.${next}`)
      i++
      continue
    }
    if (BRAND_WORD[low]) {
      out.push(BRAND_WORD[low]!)
    } else if (/^[vkmg]\d/i.test(tok)) {
      out.push(tok[0]!.toUpperCase() + tok.slice(1))
    } else {
      out.push(tok[0]!.toUpperCase() + tok.slice(1))
    }
  }
  return out.join(" ") || bare
}

/** Maker inferred from the model id: Anthropic, Google, OpenAI, Z.ai, DeepSeek, else the provider. */
export function makerOf(provider: string, id: string): string {
  const s = id.toLowerCase()
  if (/(?:^|\/|\b)claude(?:[-.]|\b)|anthropic\//.test(s)) return "Anthropic"
  if (/(?:^|\/|\b)gem(?:ini|ma)(?:[-.]|\b)|google\//.test(s)) return "Google"
  if (/(?:^|\/|\b)gpt(?:[-.]|\b)|(?:^|\/|\b)o[134](?=$|[-.])|openai\//.test(s)) return "OpenAI"
  if (/(?:^|\/|\b)glm(?:[-.]|\b)|zai[-/]|zhipu/.test(s)) return "Z.ai"
  if (/deepseek/.test(s)) return "DeepSeek"
  return provider
}

/** Translates raw provider constraints or server errors into short plain words (never raw errors, never "T3 Code"). */
export function plainWhy(raw: string | readonly string[] | undefined, kind: "provider" | "server"): string {
  const text = typeof raw === "string" ? raw : (raw?.join(" ") ?? "")
  if (kind === "provider") {
    if (/disabled|turned off/i.test(text)) return "Turned off on this server"
    if (/not signed in|sign.?in|unauth|logged? ?out|login|api.?key|credential|token|401|403|auth/i.test(text)) return "Not signed in"
    if (/not installed|not found|enoent|missing.*(cli|bin|exec)|executable/i.test(text)) return "Not installed on this server"
    if (/retired|legacy|no v2|adapter|unsupported/i.test(text)) return "Not supported on this server"
    if (/limit|quota|429/i.test(text)) return "Reached its limit"
    return "Cannot run on this server"
  }
  if (/took too long|timed? ?out/i.test(text)) return "Did not answer in time"
  if (/not signed in|unauth|401|403|session/i.test(text)) return "Could not sign in on this server"
  if (/connection refused|not running|could not (reach|connect|resolve)|econn|ssh:|mux_client|kex_exchange/i.test(text)) return "Server did not answer"
  return "Could not read models from this server"
}

/** Matches a usage-limit window to a model id for a driver. */
export function windowMatches(driver: string, windowId: string, modelId: string): boolean {
  const d = driver.toLowerCase()
  const w = windowId.toLowerCase()
  const m = modelId.toLowerCase()
  if (d === "opencode" && w.startsWith("go_")) return m.startsWith("opencode-go/")
  if (d === "antigravity") {
    if (w.startsWith("gemini-")) return m.includes("gemini")
    if (w.startsWith("3p-")) {
      const maker = makerOf("antigravity", modelId)
      return maker === "Anthropic" || maker === "OpenAI"
    }
  }
  return true
}
