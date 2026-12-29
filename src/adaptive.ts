/** Automatic choice for the God, the Leader and Party tasks, from outcomes and quota already in memory. */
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
/** Set by quota-live.ts. Until then, and while the gateway is away, quota has no say. */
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

/** `models` must already be allowed, eligible and free. The answer is `saved` or one of them. */
export function adaptiveModel(p: Project, kind: AdaptiveKind, x: { saved: string; models: readonly string[]; current?: string }): Choice {
  // Audio without transcription belongs to one route. Moving away would change what the model hears.
  if (voiceDeliveryFor(p, x.saved) === "audio") return { model: x.saved }
  const models = x.models.filter(m => voiceDeliveryFor(p, m) !== "audio")
  return chooseModel({ ...x, models, demand: demandOf(kind), ...evidence(kind) })
}

const demandOf = (kind: AdaptiveKind) => kind === "routine" ? "routine" : "demanding"
function evidence(kind: AdaptiveKind) {
  // Read first: a reading of this very moment must not look like one from the future.
  const quota = quotaSource.read(), now = Date.now()
  return { records: tracks(kind, now), room: (m: string) => headroom(m, quota.accounts, quota.at, now),
    empty: (m: string) => exhausted(m, quota.accounts, quota.at, now) }
}

/** A fresh reading says that no account of its provider has anything left. Starting there would only end in a limit. */
export function outOfQuota(model: string): boolean {
  const quota = quotaSource.read()
  return exhausted(model, quota.accounts, quota.at, Date.now())
}

/** Auto may leave the saved model only where the owner lets work go on with another one. */
export const adapts = (p: Project, tier: "god" | "leader", own?: Partial<Record<Tier, string>>) =>
  p.fallback === "auto" && p.partyOrder !== "configured" && !own?.[tier]?.trim()

/** Why a started agent differs from the saved model. Explains the model that really started, not a later choice. */
export function adaptiveReason(p: Project, tier: "god" | "leader", saved: string, model: string): string {
  const { why } = chooseModel({ saved, models: [model], ...evidence(tier) })
  return adaptiveLine(model, saved, why ?? "it is available now")
}

type PickOptions = NonNullable<Parameters<typeof pick>[2]>

/** Auto's order for this role, or nothing where the saved choice decides. Also for a reading that starts nothing. */
export function preference(p: Project, tier: Tier, own?: PickOptions["own"], keep?: string): Prefer | undefined {
  if ((tier !== "god" && tier !== "leader") || !adapts(p, tier, own)) return
  const current = tier === "god" ? p.god?.model : undefined
  return (saved, models) => {
    const same = keep && [saved, ...models].find(m => m === keep)
    if (same && !outOfQuota(same)) return same
    return adaptiveModel(p, tier, { saved, models, current }).model
  }
}

/** Ordinary selection with its waits and limits. `keep` holds a turn of several steps on the model that began it. */
export const pickAdaptive = (p: Project, tier: "god" | "leader", x: PickOptions = {}, keep?: string) =>
  pick(p, tier, { ...x, prefer: preference(p, tier, x.own, keep) })

/** One plain sentence for the quest or the chat when Auto left the saved model. */
function adaptiveLine(model: string, saved: string, why: string) {
  const name = (m: string) => label(splitModel(m).key, modelList().models) || m
  return `Using ${name(model)} instead of ${name(saved)}: ${why}.`
}
