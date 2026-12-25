/** Which model a tier uses, what the Leader may name, and which models have reached their limit. */
import { modelList } from "./catalog.ts"
import { splitModel } from "./model-list.ts"
import { label } from "./model-words.ts"
import { get, listen, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Project, Quest, Settings, Tier, WaitCause } from "./types.ts"

const LIMIT_MS = 30 * 60_000
export const LIMIT = /(usage|rate|session|weekly|daily|spending)[ _-]?limit|limit (was )?(reached|exceeded)|hit (your|the) .{0,20}limit|quota|too many requests|\b429\b|insufficient (credits?|balance|funds|quota)|credit balance|out of (credits|quota)|overloaded/i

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

/** The agent did not work, because its model has nothing left. */
export const limitHit = (l: t3.Look) => (l.state === "failed" && LIMIT.test(`${l.why ?? ""} ${l.text}`)) || (l.state === "done" && l.text.length < 600 && LIMIT.test(l.text) && !t3.answer(l.text))

export function spent(model: string) {
  const now = Date.now()
  const k = modelKey(model)
  if (k) limited.set(k, now + LIMIT_MS)
  persist(now)
}

export function clearLimits() {
  limited.clear()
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

/** The model to use for a tier, or why it waits (and which others the owner may choose). */
export function pick(p: Project, tier: Tier, x: { wanted?: string; own?: Partial<Record<Tier, string>>; instead?: Partial<Record<Tier, string>> } = {}): { model: string } | Wait {
  const now = Date.now()
  prune(now)
  const list = allowedFor(p, tier)
  const first = list[0]
  const own = x.own?.[tier]?.trim() || undefined
  const want = own ?? allow(p, tier, x.wanted) ?? first
  if (!want) return { wait: `No model is chosen for the ${tier}. Choose one in the settings of the workspace.`, owner: true, cause: "owner" }
  const until = (m: string) => limitUntil(m, now)
  const free = (m: string) => !until(m)
  if (free(want)) return { model: want }
  if (p.fallback === "auto") {
    const found = list.find(free)
    if (found) return { model: found }
    return { owner: true, cause: "limit", wait: `Every allowed model for the ${tier} has reached its limit. Allow another one in the settings of the workspace, or wait: I try again within 30 minutes.` }
  }
  const alt = allow(p, tier, x.instead?.[tier])
  if (alt && free(alt)) return { model: alt }
  const hit = alt && !free(alt) ? alt : want
  const hitKey = modelKey(hit)
  const models = list.filter(m => modelKey(m) !== hitKey).map(m => {
    const u = until(m)
    return u ? { model: m, until: u } : { model: m }
  })
  if (!models.length) return { owner: true, cause: "limit", wait: `The model ${hit} has reached its limit. Allow another one in the settings of the workspace, or wait: I try again within 30 minutes.` }
  return { owner: true, cause: "owner", wait: `The model ${hit} has reached its limit. Choose another model, switch to Automatic, or wait: I try again within 30 minutes.`, wants: { tier, model: hit, models } }
}
