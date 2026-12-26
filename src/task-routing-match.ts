/**
 * Pure model classification, server/catalog eligibility, and non-coincidental Teach rule matching
 * used by src/task-routing.ts. No store imports.
 */
import { CATALOG_FRESH_MS, type ModelList, type ServerCatalog } from "./model-list.ts"
import { familyOf, splitModel, type Family } from "./model-words.ts"
import type { Project, Server, TeachRule } from "./types.ts"

export type EligibilityEnv = {
  list: ModelList
  canRun: (server: Server, model: string) => boolean
}

/**
 * Conservative classification of strong/high-tier model families.
 * - Strong (`true`): frontier & paid primary families (`fable`, `opus`, `sonnet`, `gemini-neon`, `gpt-astra`, `gpt-sol`).
 * - Not strong (`false`): DeepSeek everyday families (`deepseek-flash`, `deepseek-pro`), light/fast/budget families
 *   (`haiku`, `gemini-hydrogen`, `gemini-helium`, `gpt-terra`, `gpt-luna`, `glm`, `glm-flash`), and unknown families.
 */
const STRONG_FAMILIES: ReadonlySet<Family> = new Set<Family>([
  "fable",
  "opus",
  "sonnet",
  "gemini-neon",
  "gpt-astra",
  "gpt-sol",
])

/** Returns true only for positively classified strong model families; unknown models return false conservatively. */
export function isStrongModel(model: string): boolean {
  if (typeof model !== "string" || !model.trim()) return false
  const fam = familyOf(model)
  return fam !== undefined && STRONG_FAMILIES.has(fam)
}

export const isDeepSeekFamily = (fam: Family | undefined): boolean =>
  fam === "deepseek-flash" || fam === "deepseek-pro"

/** Approved, enabled, online non-Gods servers this project may run tasks on without waking or purchasing capacity. */
export function approvedServers(p: Project, servers: readonly Server[]): Server[] {
  return servers.filter(s => {
    if (!s.on || s.only === "gods") return false
    if (s.rented && (s.rented.project !== p.id || s.rented.state !== "awake" || s.rented.drain)) return false
    if (s.load && !s.load.online) return false
    return p.rule === "any" || p.servers.includes(s.id) === (p.rule === "only")
  })
}

function freshServerCatalog(read: ServerCatalog | undefined, now: number): boolean {
  if (!read || !read.ok) return false
  const goodAt = typeof read.goodAt === "number" && Number.isFinite(read.goodAt)
    ? read.goodAt
    : (typeof read.at === "number" && Number.isFinite(read.at) ? read.at : undefined)
  return goodAt !== undefined && goodAt > 0 && now - goodAt < CATALOG_FRESH_MS
}

/**
 * Positive current catalog evidence on an approved server, required for automatic DeepSeek selection.
 * `canRun` alone permits unknown providers and unlisted models, so it is insufficient on its own.
 */
export function positiveCatalogServers(spec: string, servers: readonly Server[], env: EligibilityEnv, now: number): Server[] {
  const { key } = splitModel(spec)
  if (!key) return []
  const entry = env.list.models.find(m => m.key === key)
  if (!entry) return []
  return servers.filter(s => {
    if (!env.canRun(s, spec)) return false
    if (!freshServerCatalog(env.list.servers.find(sc => sc.id === s.id), now)) return false
    const row = entry.servers.find(ms => ms.id === s.id)
    if (!row || !row.can || row.listed === false) return false
    return !(typeof row.until === "number" && row.until > now)
  })
}

/** General server availability check for explicit/strong models (supports unlisted models when `canRun` allows them). */
export function runnableServers(spec: string, servers: readonly Server[], env: EligibilityEnv, now: number): Server[] {
  const { key } = splitModel(spec)
  if (!key) return []
  const entry = env.list.models.find(m => m.key === key)
  return servers.filter(s => {
    if (!env.canRun(s, spec)) return false
    if (!entry) return true
    const row = entry.servers.find(ms => ms.id === s.id)
    if (row) return row.can && !(typeof row.until === "number" && row.until > now)
    const read = env.list.servers.find(sc => sc.id === s.id)
    return !(read && read.ok && read.more === 0)
  })
}

function versionOf(spec: string): number[] {
  const { id } = splitModel(spec)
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

export function rankByVersionAndServers(specs: readonly string[], serverCount: (spec: string) => number): string[] {
  const index = new Map(specs.map((s, i) => [s, i]))
  return [...specs].sort((a, b) => {
    const v = compareVersions(versionOf(b), versionOf(a))
    if (v !== 0) return v
    const sc = serverCount(b) - serverCount(a)
    if (sc !== 0) return sc
    return (index.get(a) ?? 0) - (index.get(b) ?? 0)
  })
}

// --- Non-coincidental Teach rule matching ---

const COMMON_WORDS = new Set(`the and for with that this these those from are was were been being has have had not but all any
  its our your you they them their then than when what which who how why where here there one two can could should would will
  just only very also too more most much many some each other after before about over under again still into out off new now
  get got make makes made want wants need needs please let put use uses thing things work works like does did done
  que com para por uma uns umas dos das nos nas nao mais mas como quando onde qual quem este esta estes estas esse essa isso isto
  der die das und ist nicht mit fur ein eine einen einem einer auf den dem des von sich auch als aus bei nach wie sind wird
  los las del con una unos unas pero mas muy este esto ese eso hacer haz puede`.split(/\s+/))

const SHORT_KEEP = new Set(["ui", "ux", "db", "ci", "cd", "qa", "os", "ai", "ts", "js", "go", "py"])

// Broad or boilerplate task words that must not trigger a rule on their own.
const BROAD_STEMS = new Set([
  "add", "chang", "check", "clear", "cod", "data", "expens", "fast", "feel", "fil", "fix", "hard", "help", "intro",
  "item", "list", "long", "look", "mak", "model", "nam", "new", "not", "often", "old", "page", "part", "phon",
  "possibl", "quest", "remov", "run", "search", "set", "short", "show", "simpl", "small", "start", "step", "task",
  "text", "tim", "turn", "updat", "us", "word", "work", "writ",
])

const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]+/gu
const KEEP_ING = new Set(["setting", "string", "thing", "billing", "pricing", "routing", "testing", "logging", "nothing"])

function stemWord(raw: string): string {
  let w = raw
  if (w.length <= 3) return w
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y"
  if (w.length > 5 && /(?:sh|ch|x|z|s)es$/.test(w)) w = w.slice(0, -2)
  else if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1)
  if (w.length > 5 && w.endsWith("ing") && !KEEP_ING.has(w)) {
    w = w.slice(0, -3)
    return w.length > 4 && w.endsWith("e") ? w.slice(0, -1) : w
  }
  if (w.length > 5 && w.endsWith("ed")) {
    w = w.slice(0, -2)
    return w.length > 4 && w.endsWith("e") ? w.slice(0, -1) : w
  }
  if (w.length > 5 && w.endsWith("er")) return w.slice(0, -2)
  return w.length > 4 && w.endsWith("e") ? w.slice(0, -1) : w
}

export function tokensOf(text: string): Set<string> {
  const plain = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC")
  const out = new Set<string>()
  for (const run of plain.match(UNSPACED) ?? []) {
    const signs = [...run]
    for (let i = 0; i + 1 < signs.length; i++) out.add(signs[i]! + signs[i + 1]!)
  }
  const spaced = plain.replace(UNSPACED, " ")
  for (const m of spaced.matchAll(/\b([a-z]{2,12})-([a-z]{2,12})\b/g)) {
    const joined = `${m[1]!}${m[2]!}`
    if (!COMMON_WORDS.has(joined)) out.add(stemWord(joined))
  }
  for (const raw of spaced.split(/[^\p{L}\p{M}\p{N}]+/u)) {
    if (!raw || COMMON_WORDS.has(raw)) continue
    if (raw.length < 3 && !SHORT_KEEP.has(raw)) continue
    out.add(stemWord(raw))
  }
  return out
}

const isSpecificToken = (tok: string) => !BROAD_STEMS.has(tok)

export function isEverydayRule(rule: TeachRule): boolean {
  if (rule.id === "everyday") return true
  const onlyDeepSeek = !!rule.families?.length && rule.families.every(isDeepSeekFamily)
  return onlyDeepSeek && /\beveryday\b/i.test(rule.for)
}

/**
 * Matches an owner Teach rule against a task without inventing rules from coincidental words.
 * - Ignores `rule.name` so mentioning a model name never triggers a rule by accident.
 * - Matches `rule.for` when at least one specific topic token matches, or 2+ non-common tokens match.
 * - Matches an example only when 2+ distinct tokens of that single example match and at least 1 is specific.
 * - An everyday DeepSeek rule does not auto-match hard (4–5) or high-risk tasks.
 */
export function ruleApplies(rule: TeachRule, taskTokens: ReadonlySet<string>, hardOrRisky: boolean): boolean {
  if (hardOrRisky && isEverydayRule(rule)) return false
  const forHits = [...tokensOf(rule.for)].filter(tok => taskTokens.has(tok))
  if (forHits.some(isSpecificToken) || forHits.length >= 2) return true
  for (const eg of rule.examples) {
    const egHits = [...tokensOf(eg)].filter(tok => taskTokens.has(tok))
    if (egHits.length >= 2 && egHits.some(isSpecificToken)) return true
  }
  return false
}

export function resolveMarkedRule(rules: readonly TeachRule[], rawRule: unknown): TeachRule | undefined {
  if (!rawRule) return undefined
  if (typeof rawRule === "object" && "id" in rawRule && typeof (rawRule as { id?: unknown }).id === "string") {
    return rules.find(r => r.id === (rawRule as { id: string }).id)
  }
  const n = typeof rawRule === "number" ? rawRule : typeof rawRule === "string" ? Number(/^\s*r?(\d+)\s*$/i.exec(rawRule)?.[1]) : NaN
  return Number.isInteger(n) && n >= 1 ? rules[n - 1] : undefined
}
