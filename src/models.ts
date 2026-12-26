/** Which model a tier uses, what the Leader may name, and which models have reached their limit. */
import { FLASH_ANGEL } from "./model-sets.ts"
import { modelList } from "./catalog.ts"
import { makerOf, splitModel } from "./model-list.ts"
import { label } from "./model-words.ts"
import { get, listen, save } from "./store.ts"
import type * as t3 from "./t3.ts"
import type { Project, Quest, Settings, Tier, WaitCause } from "./types.ts"

const MIN = 60_000, DAY = 86_400_000
/** Without a word about when it ends: soon at first, then less often. */
const GUESSES = [5 * MIN, 10 * MIN, 20 * MIN, 30 * MIN]
export type ModelFailure = "limit" | "capacity" | "disabled" | "other"
export const disabledForProject = /provider instance ["'][^"']+["'] is disabled for project\b/i
// T3 can report errors from any tool the agent used. A rate limit only
// belongs to the model when the provider identifies itself or the whole
// error is a known model quota response. Never search the surrounding log.
const modelProvider = /^(?:OpenAI|Codex|Anthropic|Claude(?:Agent)?|Antigravity|Gemini|Google|DeepSeek|OpenCode)$/i
const capacity = /^(?:(?:HTTP )?429\b|(?:rate|usage|session|weekly|daily|spending)[ _-]limit[ _-](?:reached|exceeded|exhausted|error)|insufficient[ _-](?:credits?|balance|funds|quota)|quota (?:reached|exceeded|exhausted)|credit balance is too low)\b/i
const overload = /\b(?:overloaded(?:_error)?|temporarily unavailable|service unavailable|at capacity|no capacity(?: available)?|server is busy|capacity exceeded)\b|\b(?:http|status(?:\s+code)?)\s*(?:503|529)\b/i
const overloadStatus = /^(?:503|529)$/i

function providerMatches(source: unknown, model?: string): boolean {
  if (typeof source !== "string" || !modelProvider.test(source)) return false
  if (model === undefined) return true
  const { provider, id } = splitModel(model)
  const family = (name: string) => name.toLowerCase().replace(/^codex$/, "openai")
    .replace(/^claude(agent)?$/, "anthropic").replace(/^gemini$/, "google")
  return family(source) === family(provider) || family(source) === family(makerOf(provider, id))
}

const usage = /^You hit your usage limit\.?(?: Resets in (?:\d+[dhms])+\.?)?$/i
const codexUsage = /^You['’]ve hit your usage limit\.?(?: Resets in (?:\d+[dhms])+\.?| (?:Upgrade to |To get more usage, |Try again (?:at|in) |Visit https:\/\/chatgpt\.com\/codex\/settings\/usage).+)?$/i

function usageLimit(detail: string, model?: string) {
  return usage.test(detail) || (providerMatches("Codex", model) && codexUsage.test(detail))
}

/** Classify a model error so capacity hiccups and disabled projects never record persistent limits. */
export function modelFailure(raw: string, model?: string): ModelFailure {
  // The two wrappers come from t3.start and t3.send.
  let detail = raw.trim().replace(/^The server \S+ (?:started nothing|did not take the message):\s*/, "")
  if (disabledForProject.test(detail)) return "disabled"
  if (detail.startsWith('"') || detail.startsWith("{")) {
    let error: unknown
    try { error = JSON.parse(detail) } catch { return "other" }
    if (typeof error === "string") {
      detail = error
      if (disabledForProject.test(detail)) return "disabled"
    } else if (error && typeof error === "object") {
      const { providerInstanceId, provider: name, code, type, message, status } = error as Record<string, unknown>
      if (typeof message === "string" && disabledForProject.test(message)) return "disabled"
      const values = [code, type, status, message]
      const providerOk = providerMatches(providerInstanceId ?? name, model)
        && (providerInstanceId == null || name == null || providerMatches(name, model))
      if (providerOk) {
        if (typeof message === "string" && usageLimit(message, model)) return "limit"
        if (values.some(value => (typeof value === "string" || typeof value === "number") && capacity.test(String(value)))) return "limit"
      }
      if ((providerInstanceId == null && name == null) || providerOk) {
        if (values.some(value => (typeof value === "string" || typeof value === "number")
          && (overload.test(String(value)) || overloadStatus.test(String(value))))) return "capacity"
      }
      return "other"
    } else return "other"
  }
  const named = /^(\w+)(?: API| AI)?(?: returned)?[: ]+(.+)$/i.exec(detail)
  if (named && providerMatches(named[1], model)) {
    if (capacity.test(named[2]!) || usageLimit(named[2]!, model)) return "limit"
    if (overload.test(named[2]!) || overloadStatus.test(named[2]!)) return "capacity"
  }
  if (usageLimit(detail, model)) return "limit"
  if (providerMatches("Antigravity", model) && /^You have reached your Antigravity quota for this period\.?(?: Resets in (?:\d+[dhms])+\.?)?$/i.test(detail)) return "limit"
  if (overload.test(detail)) return "capacity"
  return "other"
}

// The same evidence is required on launch, on retry and after a failed turn.
export const LIMIT = { test: (raw: string, model?: string) => modelFailure(raw, model) === "limit" }

/** Internal diagnostic text from a look result, keeping raw provider limit/reset details off owner-facing `why`. */
export const limitSaid = (l: t3.Look) => `${l.diagnostic ?? ""} ${l.why ?? ""} ${l.text}`

export const limited = new Map<string, number>()
const modelKey = (m: string) => splitModel(m.trim()).key

function hydrate(s: Settings | undefined) {
  const now = Date.now()
  for (const x of s?.limits ?? []) {
    const k = modelKey(x.model)
    if (k && x.until > now && x.until > (limited.get(k) ?? 0)) limited.set(k, x.until)
  }
}
hydrate(get("settings", "main"))
listen(c => { if (c.kind === "settings" && "doc" in c && c.doc.id === "main") hydrate(c.doc) })

function persist(now = Date.now()) {
  for (const [m, u] of limited) if (u <= now) limited.delete(m)
  const s = get("settings", "main")
  if (!s) return
  const limits = [...limited.entries()].map(([model, until]) => ({ model, until }))
  const next = limits.length ? limits : undefined
  if (!next && !s.limits?.length) return
  save("settings", { ...s, limits: next })
}

function prune(now = Date.now()) {
  let stale = false
  for (const [m, u] of limited) if (u <= now) { limited.delete(m); stale = true }
  const s = get("settings", "main")
  if (s && (stale || s.limits?.some(x => x.until <= now))) persist(now)
}

function limitUntil(m: string, now: number): number | undefined {
  const k = modelKey(m)
  if (!k) return undefined
  let best: number | undefined
  for (const [entry, u] of limited) {
    if (u > now && modelKey(entry) === k && (best === undefined || u > best)) best = u
  }
  return best
}

/** Whether a model has nothing left right now. */
export const atLimit = (m: string) => limitUntil(m, Date.now()) !== undefined

/** The agent did not work, because its model has nothing left. */
export function limitHit(l: t3.Look & { lost?: boolean }, model?: string) {
  // text is the last assistant turn, even when T3 reports a failure without an error.
  if (l.state === "failed") return !l.lost && (l.providerLimited ?? modelFailure(l.diagnostic ?? l.why ?? "", model) === "limit")
  // A short unsuccessful completed response that is purely a provider limit message.
  return l.state === "done" && l.text.length < 600 && !/[{}]/.test(l.text) && modelFailure(l.text, model) === "limit"
}

export function deepSeek(model: string) {
  const { provider, id } = splitModel(model)
  return makerOf(provider, id).toLowerCase() === "deepseek"
}

const UNITS: Record<string, number> = { d: DAY, h: 60 * MIN, m: MIN, s: 1000 }

/** When the limit ends, as the model itself says: "Resets in 43m44s", "try again in 5 minutes", "resets at 2026-01-02T03:04:05Z", "reached|1767323045". */
export function resetAt(said: string, now = Date.now()): number | undefined {
  const inside = /\b(?:resets?|try again|retry|available(?: again)?|refresh(?:es)?)\b[^.\n]{0,24}?\b(?:in|after)\s+(\d[^\n]{0,60})/i.exec(said)
  if (inside) {
    const part = /[\s,]*(?:and\s+)?(\d+(?:\.\d+)?)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?![a-z])/iy
    let ms = 0
    for (let x = part.exec(inside[1]!); x; x = part.exec(inside[1]!)) ms += Number(x[1]) * UNITS[x[2]![0]!.toLowerCase()]!
    if (ms > 0) return now + ms
  }
  const iso = /\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)/.exec(said)
  const stamp = /\|\s*(\d{10})(\d{3})?\b/.exec(said)
  const at = iso ? Date.parse(iso[0]) : stamp ? Number(stamp[1]) * 1000 : NaN
  return at > now ? at : undefined
}

const strikes = new Map<string, { n: number; at: number }>()

const spenders = new Set<() => void>()
/** Told when a model has reported its limit. */
export const onSpent = (f: () => void) => void spenders.add(f)

/** Notes that a model has nothing left, until the time that it says itself. */
export function spent(model: string, said = "") {
  for (const f of spenders) f()
  const now = Date.now(), known = resetAt(said, now)
  // The limit holds for the model at every thinking level.
  const k = modelKey(model)
  if (!k) return
  if (known) {
    strikes.delete(k)
    // A little later than it says, so that the first try is not one too early.
    limited.set(k, Math.min(known + 15_000, now + 7 * DAY))
    return persist(now)
  }
  // Several agents that meet the same limit are one hit.
  if ((limited.get(k) ?? 0) > now) return
  const last = strikes.get(k)
  const n = last && now - last.at < 90 * MIN ? last.n + 1 : 0
  strikes.set(k, { n, at: now })
  limited.set(k, now + GUESSES[Math.min(n, GUESSES.length - 1)]!)
  persist(now)
}

export function clearLimits() {
  limited.clear()
  strikes.clear()
  persist()
}

/** Plain wait sentence when allowed servers exist but none can run `model`. */
export function noServer(model: string): string {
  const name = label(modelKey(model), modelList().models) || model
  return `No server that this workspace may use has ${name}. Choose another one in the settings.`
}

/** One-line chat notice when the workspace's God model changes. */
export function godModelLine(model: string): string {
  const name = label(model, modelList().models) || model
  return `From your next message on I think with ${name}.`
}

/** The model of the tier, then what else is allowed for it. */
export const allowedFor = (p: Project, tier: Tier): string[] =>
  tier === "judge" && p.models.judge === FLASH_ANGEL ? [FLASH_ANGEL] : [...new Set([p.models[tier], ...(p.allowed?.[tier] ?? [])].filter((m): m is string => !!m))]

/** The allowed model that is meant by what a Leader wrote, else undefined. */
export function allow(p: Project, tier: Tier, name: unknown): string | undefined {
  if (typeof name !== "string") return
  const s = name.trim()
  if (!s) return
  const list = allowedFor(p, tier)
  if (list.includes(s)) return s
  if (!s.includes(":")) return list.find(m => m.split(":")[0] === s)
}

export type Wait = { wait: string; owner?: boolean; wants?: Quest["wants"]; cause?: WaitCause }

const tierWord = (tier: Tier) => tier === "judge" ? "Angel" : tier

/** The model to use for a tier, or why it waits (and which others the owner may choose). */
export function pick(p: Project, tier: Tier, x: { small?: boolean; plannedFlash?: boolean; wanted?: string; own?: Partial<Record<Tier, string>>; instead?: Partial<Record<Tier, string>>; fit?: string[]; avoid?: string[]; skip?: ReadonlySet<string>; eligible?: (model: string) => boolean } = {}): { model: string } | Wait {
  const now = Date.now()
  prune(now)
  // A plan and a quest override may predate the owner's change. Never borrow another
  // role's model, even with automatic fallback, while the workspace pins Flash.
  if (tier === "judge" && p.models.judge === FLASH_ANGEL) {
    return limitUntil(FLASH_ANGEL, now)
      ? { wait: "The Angel is waiting for DeepSeek Flash to be available again.", cause: "limit", owner: false }
      : { model: FLASH_ANGEL }
  }
  const list = allowedFor(p, tier).filter(m => !deepSeek(m))
  const first = p.models[tier]
  const own = x.own?.[tier]?.trim() || undefined
  const want = own ?? allow(p, tier, x.wanted) ?? first
  if (!want) return { wait: `No model is chosen for the ${tierWord(tier)}. Choose one in the settings of the workspace.`, owner: true, cause: "owner" }
  const plannedFlash = x.plannedFlash && want === FLASH_ANGEL && allow(p, tier, want) === want
  if (deepSeek(want) && !(tier === "party" && (x.small === true || plannedFlash)))
    return { wait: `Choose another model for the ${tierWord(tier)}. DeepSeek needs a small everyday quest or an allowed Flash implementation card.`, cause: "owner", owner: true }
  const until = (m: string) => limitUntil(m, now)
  const permitted = (m: string) => !x.skip?.has(m) && (!x.eligible || x.eligible(m))
  const free = (m: string) => !until(m) && permitted(m)
  const avoided = new Set(x.avoid)
  // When a stand-in is needed anyway, it is rather not the one that built it.
  const other = (m: string) => free(m) && !avoided.has(modelKey(m))
  // The chosen model does the work as long as it can. The others in the list are stand-ins for its limit, and nothing else is a reason for one:
  // on 26 December the Angel of everything that Astra had built went to Opus, although the owner wanted Astra for both.
  if (!until(want)) return { model: want }
  // The models that the owner's rules give for this kind of work, which come before the rest.
  const fit = (x.fit ?? []).filter(m => list.includes(m))
  const alternate = allow(p, tier, x.instead?.[tier])
  const chosen = alternate && list.includes(alternate) ? alternate : undefined
  // The next fitting one takes over by itself; an explicit "ask" still asks, and so does the owner's own choice.
  const byRule = p.fallback === undefined && !own && fit.length > 0 && list.some(free)
  if (p.fallback === "auto" || byRule) {
    const order = own ? list : [...(byRule && chosen ? [chosen] : []), ...fit, ...list]
    const found = (own ? undefined : order.find(other)) ?? order.find(free)
    if (found) return { model: found }
    // Nobody named a second model for this tier. Rather than let all work stand still, borrow one that the workspace uses already.
    const pool = !p.allowed?.[tier]?.length
      ? (["leader", "judge", "god", "party"] as const).map(t => p.models[t]).filter((m): m is string => !!m && !deepSeek(m) && !list.includes(m))
      : []
    const borrowed = pool.find(free)
    if (borrowed) return { model: borrowed }
    if ([...list, ...pool].some(m => !until(m) && !permitted(m))) {
      return { owner: false, cause: "room", wait: `No eligible stand-in model is available for the ${tierWord(tier)} right now. Check the provider settings or server availability, or wait for the chosen model.` }
    }
    return { owner: false, cause: "limit", wait: `Every allowed model for the ${tierWord(tier)} has reached its limit. Allow another one in the settings of the workspace, or wait: I go on as soon as it is back.` }
  }
  const alt = chosen
  if (alt && free(alt)) return { model: alt }
  if (alt && !until(alt) && !permitted(alt)) {
    return { owner: false, cause: "room", wait: `The stand-in model ${alt} is not eligible for the ${tierWord(tier)} on the available servers.` }
  }
  const hit = alt && !free(alt) ? alt : want
  const hitKey = modelKey(hit)
  const models = list.filter(m => modelKey(m) !== hitKey).map(m => {
    const u = until(m)
    return u ? { model: m, until: u } : { model: m }
  })
  if (!models.length) return { owner: false, cause: "limit", wait: `The model ${hit} has reached its limit. Allow another one in the settings of the workspace, or wait: I go on as soon as it is back.` }
  const hasFree = models.some(m => m.until === undefined)
  return { owner: hasFree, cause: hasFree ? "owner" : "limit", wait: `The model ${hit} has reached its limit. Choose another model, switch to Automatic, or wait: I go on as soon as it is back.`, wants: { tier, model: hit, models } }
}
