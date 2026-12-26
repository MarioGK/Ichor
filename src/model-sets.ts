/** Pure model sets, routing example text, and model-name detection. Runs in browser and server. */
import { familyOf, isThere, splitModel, type Family, type Pickable } from "./model-words.ts"
import type { Tier } from "./types.ts"

export type { Pickable }

export const TIERS: readonly Tier[] = ["god", "leader", "party", "judge", "helper"]

/** Exact OpenCode route. Direct DeepSeek and OpenCode without CLI Proxy are different accounts. */
export const FLASH_ANGEL = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"
export const BALANCED: Record<Tier, string> = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: "claudeAgent/claude-opus-5-6:high",
  helper: "claudeAgent/claude-haiku-5-5:low",
}

export type SetId = "balanced" | "best" | "saving"
export type ModelSet = {
  id: SetId
  name: string
  about: string
  models: Partial<Record<Tier, string>>
}

export type TierChange = {
  tier: Tier
  from: string
  to: string
  same: boolean
}

const LEVEL_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const
const CLAUDE_FAMILIES = new Set<Family>(["fable", "opus", "sonnet", "haiku"])

function levelRank(level: string): number {
  return (LEVEL_ORDER as readonly string[]).indexOf(level.toLowerCase())
}

function versionOf(key: string): number[] {
  const { id } = splitModel(key)
  const tail = id.split("/").filter(Boolean).pop() ?? id
  return tail.match(/\d+/g)?.map(Number) ?? []
}

function compareVersions(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function rankCandidates(a: Pickable, b: Pickable, preferClaudeAgent: boolean): number {
  if (preferClaudeAgent) {
    const ap = splitModel(a.key).provider === "claudeAgent" ? 1 : 0
    const bp = splitModel(b.key).provider === "claudeAgent" ? 1 : 0
    if (ap !== bp) return bp - ap
  }
  const v = compareVersions(versionOf(b.key), versionOf(a.key))
  if (v !== 0) return v
  const sc = b.servers.filter(s => s.can).length - a.servers.filter(s => s.can).length
  if (sc !== 0) return sc
  return a.key.localeCompare(b.key)
}

function availableByFamily(list: readonly Pickable[]): Map<Family, Pickable[]> {
  const map = new Map<Family, Pickable[]>()
  for (const m of list) {
    if (!isThere(m)) continue
    const fam = familyOf(m)
    if (!fam) continue
    const arr = map.get(fam)
    if (arr) arr.push(m)
    else map.set(fam, [m])
  }
  for (const [fam, arr] of map) {
    const preferClaude = CLAUDE_FAMILIES.has(fam)
    arr.sort((a, b) => rankCandidates(a, b, preferClaude))
  }
  return map
}

/** The best model that a server can run, of the first of these families that has one. */
export function bestOf(families: readonly Family[], list: readonly Pickable[]): Pickable | undefined {
  const byFamily = availableByFamily(list)
  for (const family of families) {
    const best = byFamily.get(family)?.[0]
    if (best) return best
  }
  return undefined
}

/** Picks the wanted level if supported, else the nearest lower supported level; null when none fits. */
function pickLevel(levels: readonly string[], wanted: string): string | undefined | null {
  if (!levels.length) return undefined
  const wantLower = wanted.toLowerCase()
  const exact = levels.find(l => l.toLowerCase() === wantLower)
  if (exact) return exact
  const wantRank = levelRank(wantLower)
  if (wantRank < 0) return null
  let best: { level: string; rank: number } | undefined
  for (const l of levels) {
    const r = levelRank(l)
    if (r >= 0 && r < wantRank && (!best || r > best.rank)) best = { level: l, rank: r }
  }
  return best ? best.level : null
}

type TierSpec = { families: readonly Family[]; level: string }

const SET_SPECS: readonly { id: SetId; name: string; about: string; tiers: Record<Tier, TierSpec> }[] = [
  {
    id: "balanced",
    name: "Balanced",
    about: "Strong models for main work, light ones for helpers.",
    tiers: {
      god: { families: ["opus", "gemini-neon", "gpt-sol", "sonnet", "gpt-astra", "fable", "glm", "deepseek-pro", "gpt-terra", "gemini-helium", "gemini-hydrogen"], level: "medium" },
      leader: { families: ["opus", "fable", "gpt-astra", "gemini-neon", "gpt-sol", "sonnet", "glm", "deepseek-pro", "gpt-terra"], level: "high" },
      party: { families: ["opus", "gemini-neon", "sonnet", "gpt-sol", "gpt-astra", "glm", "gpt-terra", "deepseek-pro", "gemini-helium", "gemini-hydrogen"], level: "medium" },
      judge: { families: ["opus", "fable", "gpt-astra", "gemini-neon", "gpt-sol", "sonnet", "glm", "deepseek-pro"], level: "high" },
      helper: { families: ["haiku", "gemini-helium", "gpt-luna", "glm-flash", "deepseek-flash", "gemini-hydrogen", "sonnet", "gpt-terra"], level: "low" },
    },
  },
  {
    id: "best",
    name: "Best",
    about: "Strongest available models, with high thinking for Leader and Angel.",
    tiers: {
      god: { families: ["fable", "opus", "gpt-astra", "gemini-neon", "gpt-sol", "sonnet", "glm", "deepseek-pro"], level: "high" },
      leader: { families: ["fable", "opus", "gpt-astra", "gemini-neon", "gpt-sol", "sonnet", "glm", "deepseek-pro"], level: "max" },
      party: { families: ["fable", "opus", "gpt-astra", "gemini-neon", "gpt-sol", "sonnet", "glm", "deepseek-pro"], level: "high" },
      judge: { families: ["fable", "opus", "gpt-astra", "gemini-neon", "gpt-sol", "sonnet", "glm", "deepseek-pro"], level: "max" },
      helper: { families: ["sonnet", "gemini-neon", "gpt-sol", "gpt-terra", "haiku", "gemini-helium", "glm-flash", "deepseek-flash", "gpt-luna"], level: "medium" },
    },
  },
  {
    id: "saving",
    name: "Saving",
    about: "Light models for Party and Helpers while keeping a strong Angel.",
    tiers: {
      god: { families: ["sonnet", "gemini-helium", "gpt-terra", "glm-flash", "deepseek-flash", "gemini-hydrogen", "haiku", "gpt-luna", "gemini-neon", "opus"], level: "low" },
      leader: { families: ["sonnet", "gemini-neon", "gpt-sol", "glm", "gpt-terra", "opus", "deepseek-pro", "gemini-helium"], level: "medium" },
      party: { families: ["gemini-helium", "glm-flash", "deepseek-flash", "sonnet", "gpt-terra", "haiku", "gpt-luna", "gemini-hydrogen", "gemini-neon", "glm"], level: "low" },
      judge: { families: ["opus", "fable", "gpt-astra", "gemini-neon", "gpt-sol", "glm", "deepseek-pro", "sonnet"], level: "high" },
      helper: { families: ["haiku", "gemini-helium", "gpt-luna", "glm-flash", "deepseek-flash", "gemini-hydrogen", "gpt-terra", "sonnet"], level: "low" },
    },
  },
]

function pickForTier(byFamily: Map<Family, Pickable[]>, spec: TierSpec): string | undefined {
  for (const fam of spec.families) {
    const candidates = byFamily.get(fam)
    if (!candidates?.length) continue
    for (const m of candidates) {
      const lvl = pickLevel(m.levels, spec.level)
      if (lvl === null) continue
      return lvl ? `${m.key}:${lvl}` : m.key
    }
  }
  return undefined
}

/** Builds the three ready sets (Balanced, Best, Saving) using only models that are available. */
export function sets(list: readonly Pickable[]): ModelSet[] {
  const byFamily = availableByFamily(list)
  return SET_SPECS.map(spec => {
    const models: Partial<Record<Tier, string>> = {}
    for (const tier of TIERS) {
      const chosen = tier === "judge" && list.some(m => m.key === FLASH_ANGEL && isThere(m))
        ? FLASH_ANGEL : pickForTier(byFamily, spec.tiers[tier])
      if (chosen) models[tier] = chosen
    }
    return { id: spec.id, name: spec.name, about: spec.about, models }
  })
}

/** Shows what changes for each tier when applying a set to current workspace models. */
export function changes(
  current: Partial<Record<Tier, string>>,
  set: ModelSet | Partial<Record<Tier, string>>,
): TierChange[] {
  const next = "models" in set && set.models && typeof set.models === "object"
    ? set.models
    : set as Partial<Record<Tier, string>>
  return TIERS.map(tier => {
    const from = current[tier] ?? ""
    const to = tier === "judge" && from === FLASH_ANGEL ? from : next[tier] ?? from
    return { tier, from, to, same: from === to }
  })
}

/** Example routing text tailored to the models available on the servers (at most 1000 characters). */
export function example(list: readonly Pickable[]): string {
  const byFamily = availableByFamily(list)
  const hasNeon = !!byFamily.get("gemini-neon")?.length
  const hasOpus = !!byFamily.get("opus")?.length
  const hasSonnet = !!byFamily.get("sonnet")?.length
  const hasHaiku = !!byFamily.get("haiku")?.length

  const parts: string[] = []
  if (hasNeon) parts.push("Gemini Neon builds: most tasks, pages and pictures, and reviews with fresh eyes.")
  if (hasOpus) parts.push("Claude Opus plans, is the Angel, and takes what is hard or risky: the engine, saving, security, repairs that failed once.")
  if (hasSonnet) parts.push(`Claude Sonnet tries out what ${hasNeon ? "Neon" : "others"} built and takes medium tasks.`)
  if (hasHaiku) parts.push("Claude Haiku only looks up and runs checks, never the last word.")
  parts.push("When one has reached its limit, take the next one that is free.")
  parts.push("Whoever built something never checks it.")
  return parts.join(" ")
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function flexPattern(s: string): string {
  return escapeRe(s.trim()).replace(/(?:\\-|[\s-])+/g, "[\\s-]+")
}

const WORD_L = "(?<![\\p{L}\\p{N}_])"
const WORD_R = "(?![\\p{L}\\p{N}_])"
const KEY_L = "(?<![\\p{L}\\p{N}_/.-])"
const KEY_R = "(?![\\p{L}\\p{N}_/.-])"

// Ambiguous words in Portuguese/English that only count when next to GPT.
const BARE_FORBIDDEN = new Set(["sol", "terra"])

const FAMILY_PATTERNS: readonly { family: Family; pattern: string }[] = [
  { family: "fable", pattern: "claude[\\s-]+fable" },
  { family: "fable", pattern: "fable" },
  { family: "opus", pattern: "claude[\\s-]+opus" },
  { family: "opus", pattern: "opus" },
  { family: "sonnet", pattern: "claude[\\s-]+sonnet" },
  { family: "sonnet", pattern: "sonnet" },
  { family: "haiku", pattern: "claude[\\s-]+haiku" },
  { family: "haiku", pattern: "haiku" },
  { family: "gemini-neon", pattern: "gemini[\\s-]+(?:\\d+(?:\\.\\d+)*[\\s-]+)?neon" },
  { family: "gemini-neon", pattern: "neon" },
  { family: "gemini-hydrogen", pattern: "gemini[\\s-]+(?:\\d+(?:\\.\\d+)*[\\s-]+)?hydrogen" },
  { family: "gemini-hydrogen", pattern: "hydrogen" },
  { family: "gemini-helium", pattern: "gemini[\\s-]+(?:\\d+(?:\\.\\d+)*[\\s-]+)?helium" },
  { family: "gemini-helium", pattern: "helium" },
  { family: "gpt-astra", pattern: "gpt[\\s-]+(?:\\d+(?:\\.\\d+)*[\\s-]+)?astra" },
  { family: "gpt-astra", pattern: "astra" },
  { family: "gpt-sol", pattern: "gpt[\\s-]+(?:\\d+(?:\\.\\d+)*[\\s-]+)?sol" },
  { family: "gpt-terra", pattern: "gpt[\\s-]+(?:\\d+(?:\\.\\d+)*[\\s-]+)?terra" },
  { family: "gpt-luna", pattern: "gpt[\\s-]+(?:\\d+(?:\\.\\d+)*[\\s-]+)?luna" },
  { family: "gpt-luna", pattern: "luna" },
  { family: "glm-flash", pattern: "glm[\\s-]+(?:\\d+(?:\\.\\d+)*[\\s-]+)?flashx?" },
  { family: "glm", pattern: "glm(?![\\s-]+(?:\\d+(?:\\.\\d+)*[\\s-]+)?flashx?(?![\\p{L}\\p{N}_]))" },
  { family: "deepseek-flash", pattern: "deepseek[\\s-]+(?:v?\\d+(?:\\.\\d+)*[\\s-]+)?flash" },
  { family: "deepseek-pro", pattern: "deepseek[\\s-]+(?:v?\\d+(?:\\.\\d+)*[\\s-]+)?pro" },
]

type Hit<T extends Pickable> = { start: number; end: number; priority: number; model: T }

function scan<T extends Pickable>(text: string, re: RegExp, priority: number, model: T, out: Hit<T>[]) {
  re.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    out.push({ start: m.index, end: m.index + m[0].length, priority, model })
    if (!m[0].length) re.lastIndex++
  }
}

/** Finds available models named in a free text by human name, family name, or key. */
export function named<T extends Pickable>(text: string, list: readonly T[]): T[] {
  if (!text || !list.length) return []
  const available = list.filter(isThere)
  if (!available.length) return []
  const byFamily = availableByFamily(available) as Map<Family, T[]>

  // Sort available models so higher-ranked models win exact-name ties (e.g. claudeAgent before antigravity).
  const ordered = [...available].sort((a, b) => {
    const fa = familyOf(a), fb = familyOf(b)
    return rankCandidates(a, b, !!(fa && fb && fa === fb && CLAUDE_FAMILIES.has(fa)))
  })

  const hits: Hit<T>[] = []

  // Priority 3: exact key (with optional :level).
  for (const m of ordered) {
    if (!m.key) continue
    const re = new RegExp(`${KEY_L}${escapeRe(m.key)}(?::[\\w-]+)?${KEY_R}`, "giu")
    scan(text, re, 3, m, hits)
  }

  // Priority 2: exact display name or model id / trailing segment.
  for (const m of ordered) {
    const cleanName = m.name.trim()
    if (cleanName && !BARE_FORBIDDEN.has(cleanName.toLowerCase())) {
      const re = new RegExp(`${WORD_L}${flexPattern(cleanName)}${WORD_R}`, "giu")
      scan(text, re, 2, m, hits)
    }
    const { id } = splitModel(m.key)
    const tail = id.split("/").filter(Boolean).pop() ?? ""
    if (id && id.includes("/")) {
      const re = new RegExp(`${KEY_L}${escapeRe(id)}${KEY_R}`, "giu")
      scan(text, re, 2, m, hits)
    }
    if (tail && tail.length >= 3 && !BARE_FORBIDDEN.has(tail.toLowerCase())) {
      const re = new RegExp(`${WORD_L}${flexPattern(tail)}${WORD_R}`, "giu")
      scan(text, re, 2, m, hits)
    }
  }

  // Priority 1: family aliases (resolve to newest available in family).
  for (const { family, pattern } of FAMILY_PATTERNS) {
    const best = byFamily.get(family)?.[0]
    if (!best) continue
    const re = new RegExp(`${WORD_L}${pattern}${WORD_R}`, "giu")
    scan(text, re, 1, best, hits)
  }

  // Resolve overlapping spans: higher priority first, then longer span, then earlier start.
  hits.sort((a, b) => b.priority - a.priority || (b.end - b.start) - (a.end - a.start) || a.start - b.start)
  const kept: Hit<T>[] = []
  for (const h of hits) {
    if (kept.some(k => h.start < k.end && k.start < h.end)) continue
    kept.push(h)
  }

  kept.sort((a, b) => a.start - b.start)
  const seen = new Set<string>()
  const out: T[] = []
  for (const h of kept) {
    if (seen.has(h.model.key)) continue
    seen.add(h.model.key)
    out.push(h.model)
  }
  return out
}

/** Formats a Pickable with its default thinking level, if it has one. */
export function defaultValue(m: Pickable): string {
  if (m.level && (!m.levels.length || m.levels.includes(m.level))) return `${m.key}:${m.level}`
  if (m.levels.length) {
    const fallback = ["medium", "high", "low"].find(l => m.levels.includes(l)) ?? m.levels[0]!
    return `${m.key}:${fallback}`
  }
  return m.key
}

/** Models named in text that are not yet in `allowed` (compared without level), with default levels. */
export function missing(text: string, list: readonly Pickable[], allowed: readonly string[]): string[] {
  const have = new Set(allowed.map(a => splitModel(a).key).filter(Boolean))
  return named(text, list)
    .filter(m => !have.has(m.key))
    .map(defaultValue)
}
