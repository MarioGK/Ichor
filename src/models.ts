/** Which model a tier uses, what the Leader may name, and which models have reached their limit. */
import { atCapacity, clearCapacity, overloaded } from "./model-capacity.ts"
import { isFlash } from "./model-sets.ts"
import { modelList } from "./catalog.ts"
import { makerOf, modelRouteAllowed, splitModel } from "./model-list.ts"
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
const quota = /^(?:(?:HTTP )?429\b|(?:rate|usage|session|weekly|daily|spending)[ _-]limit[ _-](?:reached|exceeded|exhausted|error)|insufficient[ _-](?:credits?|balance|funds|quota)|quota (?:reached|exceeded|exhausted)|credit balance is too low)\b/i
const overload = /\b(?:(?:server_)?overloaded(?:_error)?|temporarily unavailable|service unavailable|(?:at|out of|over) capacity|no capacity|(?:model_)?capacity[ _-](?:exhausted|exceeded)|server is busy)\b|\b(?:http|status(?:\s+code)?)\s*(?:503|529)\b/i
const overloadStatus = /^(?:503|529)$/i

/** Only trust a capacity error inside prose when it belongs to a matching provider.
 * Without that attribution a git or npm outage could displace the working model. */
function busyError(detail: string, verified: boolean) {
  if (overloadStatus.test(detail)) return true
  const match = overload.exec(detail)
  if (!match) return false
  return verified || !match.index || /^(?:error: |(?:the |this )?(?:selected )?(?:model(?: ["'\x60]?[\w./:-]+["'\x60]?)?|server|provider|service|system|API) (?:is )?(?:currently )?)$/i.test(detail.slice(0, match.index))
}

function providerMatches(source: unknown, model?: string): boolean {
  if (typeof source !== "string" || !modelProvider.test(source)) return false
  if (model === undefined) return true
  const { provider, id } = splitModel(model)
  const family = (name: string) => name.toLowerCase().replace(/^codex$/, "openai")
    .replace(/^claude(agent)?$/, "anthropic").replace(/^gemini$/, "google")
  return family(source) === family(provider) || family(source) === family(makerOf(provider, id))
}

const usage = /^You hit your usage limit\.?(?: Resets in (?:\d+[dhms])+\.?)?$/i
const antigravityQuota = /^You have reached your Antigravity quota for this period\.?(?: Resets in (?:\d+[dhms])+\.?)?$/i
const individualReset = /^(?:⚠\uFE0F?\s*)?Individual quota reached\.(?: Please upgrade your subscription to increase your limits\.)? Resets in (?:\d+[dhms])+\.?$/i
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
        if (values.some(value => (typeof value === "string" || typeof value === "number") && quota.test(String(value)))) return "limit"
      }
      if ((providerInstanceId == null && name == null) || providerOk) {
        if (values.some(value => (typeof value === "string" || typeof value === "number")
          && busyError(String(value), providerOk))) return "capacity"
      }
      return "other"
    } else return "other"
  }
  const named = /^(\w+)(?: API| AI)?(?: returned)?[: ]+(.+)$/i.exec(detail)
  if (named && providerMatches(named[1], model)) {
    if (quota.test(named[2]!) || usageLimit(named[2]!, model)) return "limit"
    if (busyError(named[2]!, true)) return "capacity"
  }
  if (usageLimit(detail, model)) return "limit"
  if (providerMatches("Antigravity", model) && antigravityQuota.test(detail)) return "limit"
  return busyError(detail, false) ? "capacity" : "other"
}

// The same evidence is required on launch, on retry and after a failed turn.
export const LIMIT = { test: (raw: string, model?: string) => modelFailure(raw, model) === "limit" }

/** On failure the last assistant message can describe an unrelated retry.
 * Antigravity sometimes puts its reset only in a separate quota notice. */
export function limitSaid(l: t3.Look) {
  if (l.state === "done") return l.text
  const detail = (l.diagnostic ?? l.why ?? "").trim()
  if (antigravityQuota.test(detail) && !resetAt(detail) && individualReset.test(l.text.trim())) return l.text
  return detail
}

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

export function limitUntil(m: string, now: number): number | undefined {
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

/** Returns a safe reason only when the provider, rather than the agent's work, failed. */
export function recordModelFailure(model: string, look: t3.Look & { lost?: boolean }) {
  if (limitHit(look, model)) {
    spent(model, limitSaid(look))
    return { cause: "limit" as const, why: `The model ${model} has reached its limit.` }
  }
  if (look.state !== "failed" || look.lost || look.gone) return
  if (!(look.providerBusy ?? modelFailure(look.diagnostic ?? look.why ?? "", model) === "capacity")) return
  overloaded(model)
  return { cause: "room" as const, why: `The model ${model} is at capacity.` }
}

/** Launch and send errors can carry a private diagnostic as well as a safe public message. */
export function recordModelError(model: string, error: unknown) {
  const diagnostic = error instanceof Error && "diagnostic" in error && typeof error.diagnostic === "string" ? error.diagnostic : undefined
  if (error instanceof Error && "gone" in error && error.gone) return
  return recordModelFailure(model, { state: "failed", text: "", link: "", diagnostic, why: error instanceof Error ? error.message : String(error) })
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
  clearCapacity()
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
  [...new Set([p.models[tier], ...(p.allowed?.[tier] ?? [])].filter((m): m is string => !!m && modelRouteAllowed(m)))]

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

/** Auto's order (adaptive.ts). It gets only models that are allowed, eligible and free. */
export type Prefer = (saved: string, models: string[]) => string

const tierWord = (tier: Tier) => tier === "judge" ? "Angel" : tier

/** The model to use for a tier, or why it waits (and which others the owner may choose). */
export function pick(p: Project, tier: Tier, x: { small?: boolean; routineFlash?: boolean; wanted?: string; own?: Partial<Record<Tier, string>>; instead?: Partial<Record<Tier, string>>; fit?: string[]; avoid?: string[]; skip?: ReadonlySet<string>; eligible?: (model: string) => boolean; prefer?: Prefer } = {}): { model: string } | Wait {
  const now = Date.now()
  prune(now)
  return selectModel(p, tier, x, m => limitUntil(m, now), m => atCapacity(m, now))
}

/** Same selection for a preview, without pruning limits or touching capacity state. */
export function selectModel(p: Project, tier: Tier, x: NonNullable<Parameters<typeof pick>[2]>,
  limit: (model: string) => number | undefined, capacity: (model: string) => number | undefined): { model: string } | Wait {
  const configured = tier === "party" && p.partyOrder === "configured"
  const list = allowedFor(p, tier).filter(m => !deepSeek(m) || ((configured || tier === "judge") && isFlash(m)))
  const first = p.models[tier]
  const own = x.own?.[tier]?.trim() || undefined
  const want = own ?? (configured ? first : allow(p, tier, x.wanted) ?? first)
  if (!want) return { wait: `No model is chosen for the ${tierWord(tier)}. Choose one in the settings of the workspace.`, owner: true, cause: "owner" }
  if (!modelRouteAllowed(want)) return { wait: `Choose an available OpenCode model for the ${tierWord(tier)}.`, owner: true, cause: "owner" }
  if (configured && !list.includes(want))
    return { wait: `Choose an authorized Party account, model and effort instead of ${want}.`, owner: true, cause: "owner" }
  const routineFlash = x.routineFlash && isFlash(want) && allow(p, tier, want) === want
  if (deepSeek(want) && !isFlash(want) && !(tier === "party" && (x.small === true || routineFlash)))
    return { wait: `Choose another model for the ${tierWord(tier)}. DeepSeek needs a small everyday quest or eligible routine work on an allowed Flash route.`, cause: "owner", owner: true }
  const until = (m: string) => limit(m) ?? capacity(m)
  const permitted = (m: string) => !x.skip?.has(m) && (!x.eligible || x.eligible(m))
  const free = (m: string) => !until(m) && permitted(m)
  const avoided = new Set(x.avoid)
  // When a stand-in is needed anyway, it is rather not the one that built it.
  const other = (m: string) => free(m) && !avoided.has(modelKey(m))
  // An explicit choice, an owner's rule and the Angel never reach the automatic order.
  const adapt = p.fallback === "auto" && !own && !configured && tier !== "judge" && !allow(p, tier, x.wanted) && !x.fit?.length && !x.instead?.[tier]
    ? x.prefer : undefined
  const prefer = (saved: string) => {
    const models = adapt ? list.filter(m => m !== saved && other(m)) : []
    if (!models.length) return saved
    // No eligible server has the saved model now: choose among those that can start.
    const from = permitted(saved) ? saved : models[0]!
    const found = adapt!(from, models)
    return models.includes(found) ? found : from
  }
  // Without the automatic order, only a provider quota or overload can displace the selected model.
  if (!until(want)) {
    if (configured && !permitted(want))
      return { wait: "Check the selected Party account and effort on an approved server.", owner: true, cause: "owner" }
    if (tier === "party" && deepSeek(want) && x.eligible && !x.eligible(want))
      return { wait: "The selected DeepSeek model needs a current listing on an approved server.", owner: true, cause: "owner" }
    return { model: prefer(want) }
  }
  const busy: Wait = { owner: false, cause: "room", wait: `The ${tierWord(tier)} is waiting for model capacity. I will retry shortly.` }
  // The models that the owner's rules give for this kind of work, which come before the rest.
  const fit = (configured ? [] : x.fit ?? []).filter(m => list.includes(m))
  const alternate = configured ? x.instead?.party : allow(p, tier, x.instead?.[tier])
  const chosen = alternate && list.includes(alternate) ? alternate : undefined
  // The next fitting one takes over by itself; an explicit "ask" still asks, and so does the owner's own choice.
  const byRule = p.fallback === undefined && !own && fit.length > 0 && list.some(free)
  if (p.fallback === "auto" || byRule) {
    const order = own ? list : [...(byRule && chosen ? [chosen] : []), ...fit, ...list]
    const found = configured ? list.find(m => !until(m)) : (own ? undefined : order.find(other)) ?? order.find(free)
    if (found && configured && !permitted(found))
      return { wait: "Check the next Party account and effort on an approved server.", owner: true, cause: "owner" }
    if (found) return { model: prefer(found) }
    // A sole explicit primary is a restriction. Alternate effort levels are attempts
    // to provide a fallback, but share its quota. Never borrow a reviewer.
    const alternatives = p.allowed?.[tier] ?? []
    const effortOnly = first && alternatives.some(m => m !== first) && alternatives.every(m => modelKey(m) === modelKey(first))
    const pool = !configured && tier !== "judge" && (!alternatives.length || effortOnly)
      ? (["leader", "judge", "god", "party"] as const).map(t => p.models[t]).filter((m): m is string => !!m && modelRouteAllowed(m) && !deepSeek(m) && !list.includes(m))
      : []
    const borrowed = pool.find(free)
    if (borrowed) return { model: borrowed }
    if ([want, ...list, ...pool].some(m => capacity(m))) return busy
    if ([...list, ...pool].some(m => !until(m) && !permitted(m))) {
      return { owner: false, cause: "room", wait: `No eligible stand-in model is available for the ${tierWord(tier)} right now. Check the provider settings or server availability, or wait for the chosen model.` }
    }
    return { owner: false, cause: "limit", wait: `Every allowed model for the ${tierWord(tier)} has reached its limit. Allow another one in the settings of the workspace, or wait: I go on as soon as it is back.` }
  }
  const alt = chosen
  if (alt && free(alt)) return { model: alt }
  if (capacity(alt ?? want)) return busy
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
