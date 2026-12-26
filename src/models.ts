/** Which model a tier uses, what the Leader may name, and which models have reached their limit. */
import { FLASH_ANGEL } from "./model-sets.ts"
import { modelList } from "./catalog.ts"
import { splitModel } from "./model-list.ts"
import { label } from "./model-words.ts"
import { get, listen, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Project, Quest, Settings, Tier, WaitCause } from "./types.ts"

const MIN = 60_000, DAY = 86_400_000
/** Without a word about when it ends: soon at first, then less often. */
const GUESSES = [5 * MIN, 10 * MIN, 20 * MIN, 30 * MIN]
export type ModelFailure = "limit" | "capacity" | "disabled" | "other"

const DISABLED =
  /\bprovider(?:\s+instance)?\b[^\n]{0,80}\b(?:(?:is|are)\s+)?(?:disabled|not\s+enabled)\b|\b(?:(?:is|are)\s+)?(?:disabled|not\s+enabled)\s+(?:for|in|on)\s+(?:this\s+)?(?:project|workspace)\b|\b(?:disabled|not\s+enabled)\s+provider(?:\s+instance)?\b|\bprovider(?:\s+instance)?\b[^\n]{0,80}\b(?:blocked|disallowed|forbidden)\s+(?:for|in|on)\s+(?:this\s+)?(?:project|workspace)\b/i

const NON_QUOTA_LIMIT_PREFIX =
  "context|token|tokens|max_tokens|length|size|recursion|depth|stack|memory|time|timeout|turn|step|retry|char|character|line|file|output|input|payload|buffer|body|message|prompt|capacity|concurrency|concurrent"

const EXPLICIT_LIMIT = new RegExp(
  [
    String.raw`\b(?:usage|rate|session|weekly|daily|monthly|hourly|spending|spend|billing|credit|subscription|account|plan|\d+[ -]?(?:hour|hr|day|week|month))[ _-]?limit(?:ed|s|_?error|_?exceeded|_?reached)?(?![a-z])`,
    String.raw`\b(?:hit|reached|exceeded)\s+(?:your|the)\s+(?:(?!(?:${NON_QUOTA_LIMIT_PREFIX})\b)[a-z0-9_-]+\s+){0,3}limit\b`,
    String.raw`(?<!\b(?:${NON_QUOTA_LIMIT_PREFIX})[\s_-])\blimit\s+(?:(?:was|has\s+been)\s+)?(?:reached|exceeded)\b`,
    String.raw`\bquota\b[^\n]{0,30}\b(?:reached|exceeded|exhausted|depleted|used\s+up|limit(?:ed)?|full|expired|spent|ran\s+out|run\s+out|insufficient)\b`,
    String.raw`\b(?:reached|exceeded|exhausted|depleted|out\s+of|over|insufficient|no|zero|hit)\b[^\n]{0,30}\bquota\b`,
    String.raw`\b(?:quota[ _-]?(?:exceeded|reached|exhausted|limit|depleted)|insufficient[ _-]?quota|exceeded[ _-]?quota)(?![a-z])`,
    String.raw`\binsufficient[ _-]?(?:credits?|balance|funds)(?![a-z])`,
    String.raw`\bout\s+of\s+(?:credits?|quota|usage|balance|funds)\b`,
    String.raw`\bno\s+(?:remaining\s+)?(?:credits?|quota|balance|funds)\b`,
    String.raw`\b(?:credits?|credit\s+balance|account\s+balance|billing\s+balance)\b[^\n]{0,40}\b(?:too\s+low|exhausted|depleted|empty|zero|insufficient|expired|used\s+up|ran\s+out|run\s+out|below|negative|is\s+0)\b`,
    String.raw`\b(?:low|zero|empty|exhausted|depleted|negative|insufficient)\b[^\n]{0,20}\bcredit(?:s|\s+balance)?\b`,
    String.raw`\btoo\s+many\s+requests\b`,
    String.raw`\bpayment\s+required\b`,
  ].join("|"),
  "i",
)

const CAPACITY =
  /\boverloaded(?:_error)?\b|\b(?:no|insufficient|unavailable|out\s+of|at|full|lack\s+of|limited|zero)\s+(?:available\s+)?(?:model\s+|server\s+|provider\s+|backend\s+|upstream\s+)?capacity\b|\bcapacity\b[^\n]{0,30}\b(?:unavailable|exhausted|full|reached|exceeded|limited|constrained|overloaded|shortage)\b|\b(?:model_)?capacity_exhausted\b|\b(?:service|model|server|provider|backend|upstream|endpoint|api)\s+(?:is\s+)?(?:currently\s+|temporarily\s+)?(?:unavailable|overloaded|at\s+capacity|busy)\b|\btemporarily\s+unavailable\b|\b(?:high|heavy|peak)\s+(?:demand|load|traffic)\b|(?:^5(?:03|29)(?:\s*[:\-–—]|\s+(?:service|overloaded|unavailable|error|capacity)\b|$)|(?:\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s*code)?|error|code|failed\s+with|returned|got|response)[\s:=(\[]*|\(|\[)(?:503|529)\b)/im

const HTTP_429 =
  /(?:^429(?:\s*[:\-–—]|\s+(?:too\s+many|rate|quota|limit|error|resource|http)\b|$)|(?:\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s*code)?|error|code|failed\s+with|returned|got|response)[\s:=(\[]*|\(|\[)429\b)(?![^\n]{0,80}(?:overload|capacity|unavailable))/im

/** Compatible explicit limit pattern; use `modelFailure()` to distinguish capacity and disabled errors. */
export const LIMIT = new RegExp(`${EXPLICIT_LIMIT.source}|${HTTP_429.source}`, "im")

/** Distinguishes explicit usage/credit/quota/rate limits from temporary capacity/overload and project-disabled errors. */
export function modelFailure(text: string): ModelFailure {
  if (!text) return "other"
  if (DISABLED.test(text)) return "disabled"
  if (EXPLICIT_LIMIT.test(text)) return "limit"
  if (CAPACITY.test(text)) return "capacity"
  if (HTTP_429.test(text)) return "limit"
  return "other"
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

/** Classifies a failed or short unsuccessful Look response, preserving successful structured answers. */
export function lookFailure(l: t3.Look): ModelFailure {
  if (l.state === "failed") {
    const why = l.why ? modelFailure(l.why) : "other"
    return why !== "other" ? why : l.text ? modelFailure(l.text) : "other"
  }
  if (l.state === "done" && l.text.length < 600 && !t3.answer(l.text)) return modelFailure(l.text)
  return "other"
}

/** The agent did not work, because its model has nothing left. */
export const limitHit = (l: t3.Look) => lookFailure(l) === "limit"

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

export type PickOptions = {
  wanted?: string
  own?: Partial<Record<Tier, string>>
  instead?: Partial<Record<Tier, string>>
  fit?: string[]
  avoid?: string[]
  eligible?: (model: string) => boolean
}

const noEligibleWait = (hit: string, tier: Tier): Wait => ({
  owner: false,
  cause: "limit",
  wait: `The model ${hit} has reached its limit, and no eligible fallback for the ${tierWord(tier)} is available right now. Allow another one in the settings of the workspace, or wait: I go on as soon as it is back.`,
})

/** The model to use for a tier, or why it waits (and which others the owner may choose). */
export function pick(p: Project, tier: Tier, x: PickOptions = {}): { model: string } | Wait {
  const now = Date.now()
  prune(now)
  // A plan and a quest override may predate the owner's change. Never borrow another
  // role's model, even with automatic fallback, while the workspace pins Flash.
  if (tier === "judge" && p.models.judge === FLASH_ANGEL) {
    return limitUntil(FLASH_ANGEL, now)
      ? { wait: "The Angel is waiting for DeepSeek Flash to be available again.", cause: "limit", owner: false }
      : { model: FLASH_ANGEL }
  }
  const list = allowedFor(p, tier)
  const first = list[0]
  const own = x.own?.[tier]?.trim() || undefined
  const want = own ?? allow(p, tier, x.wanted) ?? first
  if (!want) return { wait: `No model is chosen for the ${tierWord(tier)}. Choose one in the settings of the workspace.`, owner: true, cause: "owner" }
  const until = (m: string) => limitUntil(m, now)
  const free = (m: string) => !until(m)
  // The chosen model does the work as long as it can. The others in the list are stand-ins for its limit, and nothing else is a reason for one:
  // on 26 December the Angel of everything that Astra had built went to Opus, although the owner wanted Astra for both.
  if (free(want)) return { model: want }
  const eligibleCache = x.eligible ? new Map<string, boolean>() : undefined
  const mayUse = (m: string) => {
    if (!x.eligible) return true
    let ok = eligibleCache!.get(m)
    if (ok === undefined) {
      ok = x.eligible(m)
      eligibleCache!.set(m, ok)
    }
    return ok
  }
  const standIn = (m: string) => free(m) && mayUse(m)
  const avoided = new Set(x.avoid)
  // When a stand-in is needed anyway, it is rather not the one that built it.
  const other = (m: string) => standIn(m) && !avoided.has(modelKey(m))
  // The models that the owner's rules give for this kind of work, which come before the rest.
  const fit = (x.fit ?? []).filter(m => list.includes(m))
  const chosen = allow(p, tier, x.instead?.[tier])
  // The next fitting one takes over by itself; an explicit "ask" still asks, and so does the owner's own choice.
  const byRule = p.fallback === undefined && !own && fit.length > 0 && list.some(standIn)
  if (p.fallback === "auto" || byRule) {
    const order = own ? list : [...(byRule && chosen ? [chosen] : []), ...fit, ...list]
    const found = (own ? undefined : order.find(other)) ?? order.find(standIn)
    if (found) return { model: found }
    // Nobody named a second model for this tier. Rather than let all work stand still, borrow one that the workspace uses already.
    const borrowable = !p.allowed?.[tier]?.length
      ? (["leader", "judge", "god", "party"] as const).map(t => p.models[t]).filter((m): m is string => !!m && !list.includes(m))
      : []
    const borrowed = borrowable.find(standIn)
    if (borrowed) return { model: borrowed }
    if ([...list, ...borrowable].some(free)) return noEligibleWait(want, tier)
    return { owner: false, cause: "limit", wait: `Every allowed model for the ${tierWord(tier)} has reached its limit. Allow another one in the settings of the workspace, or wait: I go on as soon as it is back.` }
  }
  const alt = chosen
  if (alt && standIn(alt)) return { model: alt }
  const hit = alt && !free(alt) ? alt : want
  const hitKey = modelKey(hit)
  const others = list.filter(m => modelKey(m) !== hitKey)
  const models = others.filter(mayUse).map(m => {
    const u = until(m)
    return u ? { model: m, until: u } : { model: m }
  })
  const hasFree = models.some(m => m.until === undefined)
  if (!hasFree && others.some(m => free(m) && !mayUse(m))) return noEligibleWait(hit, tier)
  if (!models.length) return { owner: false, cause: "limit", wait: `The model ${hit} has reached its limit. Allow another one in the settings of the workspace, or wait: I go on as soon as it is back.` }
  return { owner: hasFree, cause: hasFree ? "owner" : "limit", wait: `The model ${hit} has reached its limit. Choose another model, switch to Automatic, or wait: I go on as soon as it is back.`, wants: { tier, model: hit, models } }
}
