/** Pure human words for models and thinking levels. Runs in the browser and on the server. */

export type Pickable = {
  key: string
  name: string
  maker: string
  levels: readonly string[]
  level?: string
  servers: readonly { id: string; can: boolean; listed?: boolean; levels?: readonly string[]; why?: string; until?: number }[]
}

export type Family =
  | "fable"
  | "opus"
  | "sonnet"
  | "haiku"
  | "gemini-neon"
  | "gemini-hydrogen"
  | "gemini-helium"
  | "gpt-astra"
  | "gpt-sol"
  | "gpt-terra"
  | "gpt-luna"
  | "glm"
  | "glm-flash"
  | "deepseek-pro"
  | "deepseek-flash"

/** A model is available when at least one server can run it. */
export const isThere = (m: Pickable): boolean => m.servers.some(s => s.can)

/** Splits "provider/id:level" into its parts without throwing on unexpected text. */
export function splitModel(value: unknown): { key: string; provider: string; id: string; level?: string } {
  if (typeof value !== "string") return { key: "", provider: "", id: "" }
  const s = value.trim()
  if (!s) return { key: "", provider: "", id: "" }
  const slash = s.indexOf("/")
  const colon = s.lastIndexOf(":")
  const hasLevel = colon > slash && colon > 0
  const key = hasLevel ? s.slice(0, colon) : s
  const level = hasLevel ? (s.slice(colon + 1) || undefined) : undefined
  const keySlash = key.indexOf("/")
  if (keySlash <= 0) return { key, provider: "", id: key, ...(level && { level }) }
  return { key, provider: key.slice(0, keySlash), id: key.slice(keySlash + 1), ...(level && { level }) }
}

export type ModelNames = readonly Pick<Pickable, "key" | "name">[]

/** The selector's model name, without the thinking level or provider. */
export function modelName(raw: string, catalog?: ModelNames): string {
  const { key, id } = splitModel(raw)
  const name = catalog?.find(m => m.key === key)?.name.trim()
  if (name) return name
  if (key === "antigravity/gemini-4-neon") return "Gemini Neon"
  return readableId(id || key)
}

const hasWord = (text: string, word: string) => new RegExp(`(?:^|[^a-z])${word}(?:$|[^a-z])`).test(text)

/** Matches a model id (or key / Pickable) to a known family without listing every version. */
export function familyOf(model: string | Pick<Pickable, "key">): Family | undefined {
  const raw = typeof model === "string" ? model : model?.key
  if (typeof raw !== "string" || !raw.trim()) return undefined
  const { provider, id } = splitModel(raw)
  const p = provider.toLowerCase()
  const lower = id.toLowerCase()
  const full = `${p}/${lower}`

  if (hasWord(lower, "fable") && (full.includes("claude") || !p)) return "fable"
  if (hasWord(lower, "opus") && (full.includes("claude") || !p)) return "opus"
  if (hasWord(lower, "sonnet") && (full.includes("claude") || !p)) return "sonnet"
  if (hasWord(lower, "haiku") && (full.includes("claude") || !p)) return "haiku"

  if (hasWord(lower, "gemini") || p === "gemini") {
    if (hasWord(lower, "neon")) return "gemini-neon"
    if (hasWord(lower, "hydrogen")) return "gemini-hydrogen"
    if (hasWord(lower, "helium")) return "gemini-helium"
  }

  if (hasWord(lower, "gpt") || p === "codex" || p === "openai") {
    if (hasWord(lower, "astra")) return "gpt-astra"
    if (hasWord(lower, "sol")) return "gpt-sol"
    if (hasWord(lower, "terra")) return "gpt-terra"
    if (hasWord(lower, "luna")) return "gpt-luna"
  }

  if (hasWord(lower, "glm")) {
    if (/(?:^|[^a-z])flashx?(?:$|[^a-z])/.test(lower)) return "glm-flash"
    return "glm"
  }

  if (hasWord(lower, "deepseek")) {
    if (hasWord(lower, "flash")) return "deepseek-flash"
    if (hasWord(lower, "pro")) return "deepseek-pro"
  }

  return undefined
}

const GOOD_FOR: Record<Family, string> = {
  fable: "Made for deep reasoning, hard architecture, and long autonomous work.",
  opus: "Built for complex coding, deep analysis, and long multi-step work.",
  sonnet: "Balances speed and reasoning for everyday coding and general tasks.",
  haiku: "Quick and light for lookups, checks, classification, and short summaries.",
  "gemini-neon": "Handles complex coding, analysis, tool use, and visual work at speed.",
  "gemini-hydrogen": "Made for quick everyday coding, general text, and light agent steps.",
  "gemini-helium": "Quick and efficient for high-volume coding, parallel tasks, and routine automation.",
  "gpt-astra": "Built for demanding reasoning, end-to-end coding, and complex multi-step work.",
  "gpt-sol": "Made for solid everyday coding, technical planning, and steady multi-step work.",
  "gpt-terra": "Balanced for visual work, interface tasks, clear writing, and general use.",
  "gpt-luna": "Light and economical for high-volume checks, routing, and structured tasks.",
  glm: "Built for agentic coding, system programming, and multi-step tool use.",
  "glm-flash": "Quick multimodal model for visual coding, interface checks, and document work.",
  "deepseek-pro": "Built for deep analysis, hard coding, math, and long document work.",
  "deepseek-flash": "Quick and low-cost for everyday coding, chat, and high-volume agent loops.",
}

/** One short plain sentence based on what the maker says, or undefined when unknown. */
export function goodFor(model: string | Pick<Pickable, "key">): string | undefined {
  const family = familyOf(model)
  return family ? GOOD_FOR[family] : undefined
}

const LEVELS: Record<string, string> = {
  none: "No extra thinking",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Very high",
  max: "Most",
  ultra: "Ultra",
}

/** Plain English name for a thinking level; unknown levels are kept as they are. */
export function levelWords(level: string): string {
  if (typeof level !== "string") return ""
  const s = level.trim()
  if (!s) return ""
  return LEVELS[s.toLowerCase()] ?? s
}

const BRAND_WORDS: Record<string, string> = {
  gpt: "GPT",
  glm: "GLM",
  deepseek: "DeepSeek",
  ai: "AI",
}

function readableId(id: string): string {
  const tail = id.split("/").filter(Boolean).pop() ?? id
  const raw = tail.split(/[-_]+/).filter(Boolean)
  if (!raw.length) return id
  const merged: string[] = []
  for (const part of raw) {
    const prev = merged[merged.length - 1]
    if (prev && /^\d+(?:\.\d+)*$/.test(prev) && /^\d+$/.test(part)) {
      merged[merged.length - 1] = `${prev}.${part}`
    } else {
      merged.push(part)
    }
  }
  return merged.map(part => {
    const low = part.toLowerCase()
    if (BRAND_WORDS[low]) return BRAND_WORDS[low]!
    if (/^v\d+(?:\.\d+)*$/.test(low)) return `V${low.slice(1)}`
    if (/^\d/.test(part)) return part
    if (part !== low && part !== part.toUpperCase()) return part[0]!.toUpperCase() + part.slice(1)
    return low[0]!.toUpperCase() + low.slice(1)
  }).join(" ")
}

function inlineLevel(level: string): string {
  const key = level.trim().toLowerCase()
  const word = LEVELS[key]
  if (!word) return level.trim()
  return word[0]!.toLowerCase() + word.slice(1)
}

/** Readable label for a model value, e.g. "Gemini Neon, high". Never throws. */
export function label(value: string, list: readonly Pickable[] = []): string {
  try {
    if (typeof value !== "string") return ""
    const s = value.trim()
    if (!s) return ""
    const { key, id, level } = splitModel(s)
    const hit = Array.isArray(list) ? list.find(m => m && m.key === key) : undefined
    const name = hit?.name?.trim() || readableId(id || key)
    if (!level) return name
    const lvl = inlineLevel(level)
    return name && lvl ? `${name}, ${lvl}` : name || lvl
  } catch {
    return typeof value === "string" ? value : ""
  }
}
