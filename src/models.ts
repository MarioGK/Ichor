/** Which model a tier uses, what the Leader may name, and which models have reached their limit. */
import { get, listen, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Project, Quest, Settings, Tier, WaitCause } from "./types.ts"

const LIMIT_MS = 30 * 60_000
export const LIMIT = /(usage|rate|session|weekly|daily|spending)[ _-]?limit|limit (was )?(reached|exceeded)|hit (your|the) .{0,20}limit|quota|too many requests|\b429\b|insufficient (credits?|balance|funds|quota)|credit balance|out of (credits|quota)|overloaded/i

export const limited = new Map<string, number>()

function hydrate(s: Settings | undefined) {
  const now = Date.now()
  for (const x of s?.limits ?? []) if (x.until > now && x.until > (limited.get(x.model) ?? 0)) limited.set(x.model, x.until)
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

/** The agent did not work, because its model has nothing left. */
export const limitHit = (l: t3.Look) => (l.state === "failed" && LIMIT.test(`${l.why ?? ""} ${l.text}`)) || (l.state === "done" && l.text.length < 600 && LIMIT.test(l.text) && !t3.answer(l.text))

export function spent(model: string) {
  const now = Date.now()
  limited.set(model, now + LIMIT_MS)
  persist(now)
}

export function clearLimits() {
  limited.clear()
  persist()
}

/** The model of the tier, then what else is allowed for it. */
export const allowedFor = (p: Project, tier: Tier): string[] =>
  [...new Set([p.models[tier], ...(p.allowed?.[tier] ?? [])].filter((m): m is string => !!m))]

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
export function pick(p: Project, tier: Tier, x: { wanted?: string; instead?: Partial<Record<Tier, string>> } = {}): { model: string } | Wait {
  const now = Date.now()
  prune(now)
  const list = allowedFor(p, tier)
  const first = list[0]
  if (!first) return { wait: `No model is chosen for the ${tierWord(tier)}. Choose one in the settings of the workspace.`, owner: true, cause: "owner" }
  const until = (m: string) => { const u = limited.get(m); return u && u > now ? u : undefined }
  const free = (m: string) => !until(m)
  const want = allow(p, tier, x.wanted) ?? first
  if (free(want)) return { model: want }
  if (p.fallback === "auto") {
    const found = list.find(free)
    if (found) return { model: found }
    return { owner: true, cause: "limit", wait: `Every allowed model for the ${tierWord(tier)} has reached its limit. Allow another one in the settings of the workspace, or wait: I try again within 30 minutes.` }
  }
  const alt = allow(p, tier, x.instead?.[tier])
  if (alt && free(alt)) return { model: alt }
  const hit = alt && !free(alt) ? alt : want
  const models = list.filter(m => m !== hit).map(m => {
    const u = until(m)
    return u ? { model: m, until: u } : { model: m }
  })
  if (!models.length) return { owner: true, cause: "limit", wait: `The model ${hit} has reached its limit. Allow another one in the settings of the workspace, or wait: I try again within 30 minutes.` }
  return { owner: true, cause: "owner", wait: `The model ${hit} has reached its limit. Choose another model, switch to Automatic, or wait: I try again within 30 minutes.`, wants: { tier, model: hit, models } }
}
