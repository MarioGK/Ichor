import { buildOutcomes, leaderOutcomes, turnOutcome } from "./adaptive-outcomes.ts"
import { chooseModel, exhausted, headroom, records, type Choice, type Outcome, type Track } from "./adaptive-route.ts"
import { modelList } from "./catalog.ts"
import { splitModel } from "./model-list.ts"
import { label } from "./model-words.ts"
import { pick, type Prefer } from "./models.ts"
import type { Account } from "./quota-member.ts"
import { all } from "./store.ts"
import type { Project, Tier } from "./types.ts"
import { voiceDeliveryFor } from "./voice-delivery.ts"

export type AdaptiveKind = "god" | "leader" | "complex" | "routine"
export const quotaSource: { read: () => { at?: number; accounts: readonly Account[] } } = { read: () => ({ accounts: [] }) }

const KEEP_MS = 60_000, QUESTS = 60
const kept = new Map<AdaptiveKind, { at: number; tracks: Map<string, Track> }>()
export const forgetAdaptive = () => kept.clear()

function outcomes(kind: AdaptiveKind): Outcome[] {
  if (kind === "god") return all("project").flatMap(p => (p.godTurns ?? []).flatMap(turnOutcome))
  const recent = all("quest").sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at)).slice(0, QUESTS)
  return kind === "leader" ? recent.flatMap(leaderOutcomes) : buildOutcomes(recent, all("task"), kind === "routine")
}

function tracks(kind: AdaptiveKind, now: number) {
  const last = kept.get(kind)
  if (last && now >= last.at && now - last.at < KEEP_MS) return last.tracks
  const next = records(outcomes(kind), now)
  kept.set(kind, { at: now, tracks: next })
  return next
}

export function adaptiveModel(p: Project, kind: AdaptiveKind, x: { saved: string; models: readonly string[]; current?: string }): Choice {
  if (voiceDeliveryFor(p, x.saved) === "audio") return { model: x.saved }
  const models = x.models.filter(m => voiceDeliveryFor(p, m) !== "audio")
  return chooseModel({ ...x, models, demand: demandOf(kind), ...evidence(kind) })
}

const demandOf = (kind: AdaptiveKind) => kind === "routine" ? "routine" : "demanding"
function evidence(kind: AdaptiveKind) {
  const quota = quotaSource.read(), now = Date.now()
  return { records: tracks(kind, now), room: (m: string) => headroom(m, quota.accounts, quota.at, now),
    empty: (m: string) => exhausted(m, quota.accounts, quota.at, now) }
}

export function outOfQuota(model: string): boolean {
  const quota = quotaSource.read()
  return exhausted(model, quota.accounts, quota.at, Date.now())
}

export const adapts = (p: Project, tier: "god" | "leader", own?: Partial<Record<Tier, string>>) =>
  p.fallback === "auto" && p.partyOrder !== "configured" && !own?.[tier]?.trim()

export function adaptiveReason(p: Project, tier: "god" | "leader", saved: string, model: string): string {
  const { why } = chooseModel({ saved, models: [model], ...evidence(tier) })
  return adaptiveLine(model, saved, why ?? "it is available now")
}

type PickOptions = NonNullable<Parameters<typeof pick>[2]>

export function preference(p: Project, tier: Tier, own?: PickOptions["own"], keep?: string): Prefer | undefined {
  if ((tier !== "god" && tier !== "leader") || !adapts(p, tier, own)) return
  const current = tier === "god" ? p.god?.model : undefined
  return (saved, models) => {
    const same = keep && [saved, ...models].find(m => m === keep)
    if (same && !outOfQuota(same)) return same
    return adaptiveModel(p, tier, { saved, models, current }).model
  }
}

export const pickAdaptive = (p: Project, tier: "god" | "leader", x: PickOptions = {}, keep?: string) =>
  pick(p, tier, { ...x, prefer: preference(p, tier, x.own, keep) })

function adaptiveLine(model: string, saved: string, why: string) {
  const name = (m: string) => label(splitModel(m).key, modelList().models) || m
  return `Using ${name(model)} instead of ${name(saved)}: ${why}.`
}
