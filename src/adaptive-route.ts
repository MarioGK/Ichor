/** Which allowed model should think next. Pure: the caller supplies permissions, outcomes and quota.
 * Every model gets points out of the same four parts, so that a choice can be explained in one sentence. */
import type { Account, Provider, Room } from "./quota-member.ts"
import { familyOf, splitModel } from "./model-words.ts"

/** A finished turn. Quota, overload, server and owner stops never become one: they say nothing about the model. */
export type Outcome = { model: string; at: number; good: boolean; ms?: number }
export type Track = { tries: number; good: number; timed: number; medianMs?: number }
export type Parts = { reliability: number; speed: number; quota: number; start: number }
export type Choice = { model: string; why?: string }

/** Older numbers say nothing about what is left now. */
export const QUOTA_FRESH_MS = 30 * 60_000
/** Old behaviour of a model should not follow it forever. */
export const OUTCOME_MS = 30 * 86_400_000
const RECENT = 40
/** Pretend tries at 90%, so that one bad or lucky turn decides nothing. Two failures in a row can. */
const PRIOR = 20, EXPECTED = 0.9
const MIN_TIMED = 5
const FITS = 12, FLASH_ROUTINE = 2, SAVED = 5, CURRENT = 3
const HOUR = 3_600_000

const keyOf = (model: string) => splitModel(model).key
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n))

/** The owner wants these first for conversation, planning and difficult work. Fable is at least as capable. */
const strong = new Set(["gpt-astra", "opus", "gemini-neon", "fable"])
export const isStrong = (model: string) => strong.has(familyOf(model) ?? "")
/** Small independent tasks go to these first, so that the large models keep their quota for thinking. */
const light = new Set(["gemini-helium", "deepseek-flash"])
export type Demand = "demanding" | "routine"
const suits = (model: string, demand: Demand) => demand === "routine" ? light.has(familyOf(model) ?? "") : isStrong(model)
const routineFlash = (model: string, demand: Demand) => demand === "routine" && familyOf(model) === "deepseek-flash"
const hasTimes = (t: Track | undefined): t is Track & { medianMs: number } =>
  !!t?.medianMs && Number.isFinite(t.medianMs) && t.medianMs > 0 && t.timed >= MIN_TIMED

export function records(outcomes: readonly Outcome[], now: number): Map<string, Track> {
  const recent = new Map<string, Outcome[]>()
  for (const o of [...outcomes].sort((a, b) => b.at - a.at)) {
    if (!(o.at <= now) || now - o.at > OUTCOME_MS) continue
    const key = keyOf(o.model)
    const list = recent.get(key) ?? []
    if (!key || list.length >= RECENT) continue
    list.push(o)
    recent.set(key, list)
  }
  const result = new Map<string, Track>()
  for (const [key, list] of recent) {
    // A quick failure must not make a model look fast.
    const times = list.flatMap(o => o.good && o.ms !== undefined && Number.isFinite(o.ms) && o.ms > 0 ? [o.ms] : []).sort((a, b) => a - b)
    result.set(key, {
      tries: list.length,
      good: list.filter(o => o.good).length,
      timed: times.length,
      ...(times.length && { medianMs: times[Math.floor(times.length / 2)] }),
    })
  }
  return result
}

const PROVIDER: Record<string, Provider> = { claudeagent: "claude", codex: "codex", antigravity: "antigravity" }
/** Only direct accounts that the quota page reads. A proxy route spends an account we cannot name. */
export function quotaProvider(model: string): Provider | undefined {
  const { provider, id } = splitModel(model)
  return id.startsWith("zai-coding-plan/") ? "zai" : PROVIDER[provider.toLowerCase()]
}

/** 100 lasts until the reset at an even pace. Quota that soon comes back should be used, not saved. */
function pace(r: Room, now: number): number | undefined {
  if (r.reset <= now || r.hours <= 0) return
  if (r.left < 5) return r.left
  const remaining = clamp((r.reset - now) / (r.hours * HOUR), 0.01, 1)
  return Math.min(100, r.left / remaining)
}

/** What is left of the accounts in use, or nothing when the reading is missing, old or from the future. */
function current(model: string, accounts: readonly Account[], at: number | undefined, now: number): Account[] {
  const provider = quotaProvider(model)
  if (!provider || at === undefined || at > now || now - at > QUOTA_FRESH_MS) return []
  return accounts.filter(a => a.provider === provider && !a.off)
}

/** Every account in use has nothing left in a window that still runs. An account without numbers may have room. */
export function exhausted(model: string, accounts: readonly Account[], at: number | undefined, now: number): boolean {
  const mine = current(model, accounts, at, now)
  return mine.length > 0 && mine.every(a => [a.now, a.week].some(r => r && r.reset > now && r.left < 1))
}

/** Room over all accounts of a provider, or undefined when nothing current is known. */
export function headroom(model: string, accounts: readonly Account[], at: number | undefined, now: number): number | undefined {
  const rooms = current(model, accounts, at, now).flatMap(a => {
    const known = [a.now, a.week].flatMap(r => r ? [pace(r, now)] : []).filter(n => n !== undefined)
    return known.length ? [Math.min(...known)] : []
  })
  // Steps of ten keep a small new reading from moving a conversation to another thread.
  return rooms.length ? Math.round(rooms.reduce((n, r) => n + r, 0) / rooms.length / 10) * 10 : undefined
}

export function parts(model: string, record: Track | undefined, room: number | undefined, reference?: Track, demand: Demand = "demanding"): Parts {
  const { tries = 0, good = 0, timed = 0, medianMs } = record ?? {}
  const comparable = medianMs && reference?.medianMs && timed >= MIN_TIMED && reference.timed >= MIN_TIMED
  return {
    reliability: 100 * (good + PRIOR * EXPECTED) / (tries + PRIOR),
    // Twice as fast is worth eight points of reliability, never more than ten.
    speed: comparable ? clamp(8 * Math.log2(reference.medianMs! / medianMs), -10, 10) : 0,
    quota: room === undefined ? 0 : Math.min(0, (room - 50) / 2),
    start: suits(model, demand) ? FITS + (routineFlash(model, demand) ? FLASH_ROUTINE : 0) : 0,
  }
}

const total = (p: Parts) => p.reliability + p.speed + p.quota + p.start

/** Chooses only from `models` and `saved`. The order of `models` breaks ties. */
export function chooseModel(x: {
  saved: string
  models: readonly string[]
  current?: string
  demand?: Demand
  records: ReadonlyMap<string, Track>
  room: (model: string) => number | undefined
  /** Nothing is left there. It is chosen only when that is so for all of them. */
  empty?: (model: string) => boolean
}): Choice {
  const demand = x.demand ?? "demanding"
  const savedTrack = x.records.get(keyOf(x.saved))
  const open = x.models.filter(m => !x.empty?.(m))
  const savedTimed = hasTimes(savedTrack)
  const peerRef = !savedTimed ? (() => {
    const seen = new Set<string>()
    const timed = open.flatMap(m => {
      const k = keyOf(m)
      if (k === keyOf(x.saved) || seen.has(k) || !suits(m, demand)) return []
      const t = x.records.get(k)
      if (!hasTimes(t)) return []
      seen.add(k)
      return [t]
    })
    return timed.length >= 2 ? timed.reduce((a, b) => a.medianMs <= b.medianMs ? a : b) : undefined
  })() : undefined
  const reference = savedTimed ? savedTrack : peerRef
  const measure = (m: string) => {
    const p = parts(m, x.records.get(keyOf(m)), x.room(m), reference, demand)
    // When saved lacks timed runs, penalize slower suited peers without giving unmeasured saved work a speed penalty.
    if (!savedTimed && peerRef) p.speed = suits(m, demand) ? Math.min(0, p.speed) : 0
    return p
  }
  const base = measure(x.saved)
  const score = (m: string, p: Parts) => total(p) + (keyOf(m) === keyOf(x.saved) ? SAVED : 0)
    + (x.current && keyOf(m) === keyOf(x.current) ? CURRENT : 0)
  // Another thinking level of the saved model has the same account, so it is no way out.
  const leave = !!x.empty?.(x.saved)
  let best = { model: x.saved, parts: base, score: leave ? -Infinity : score(x.saved, base) }
  for (const model of open) {
    // Another thinking level spends the same quota and has the same record.
    if (keyOf(model) === keyOf(x.saved)) continue
    const p = measure(model), s = score(model, p)
    if (s > best.score + 1e-9) best = { model, parts: p, score: s }
  }
  return best.model === x.saved ? { model: x.saved } : { model: best.model, why: leave ? MORE_QUOTA : reason(base, best.parts, x.demand) }
}

const MORE_QUOTA = "it has more quota left"
/** The part that moved the choice most. No account, number of accounts or percentage: members can read this. */
function reason(from: Parts, to: Parts, demand: Demand = "demanding"): string {
  const why: [number, string][] = [
    [to.quota - from.quota, MORE_QUOTA],
    [to.reliability - from.reliability, "it finished more of its recent work"],
    [to.speed - from.speed, "it finishes sooner"],
    [to.start - from.start, demand === "routine" ? "it suits small independent work" : "it is stronger at demanding work"],
  ]
  return why.reduce((a, b) => b[0] > a[0] ? b : a)[1]
}
