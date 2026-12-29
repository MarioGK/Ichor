/** Automatic choice for the God, the Leader and Party tasks, from outcomes and quota already in memory. */
import { chooseModel, headroom, records, type Choice, type Outcome, type Track } from "./adaptive-route.ts"
import { modelList } from "./catalog.ts"
import { duration, taskHistory } from "./model-attempts.ts"
import { splitModel } from "./model-list.ts"
import { label } from "./model-words.ts"
import { pick } from "./models.ts"
import type { Account } from "./quota-member.ts"
import { all } from "./store.ts"
import type { KeptTask } from "./engine/kept.ts"
import type { AgentRun, GodTurn, Project, Quest, Tier } from "./types.ts"
import { voiceDeliveryFor } from "./voice-delivery.ts"

export type AdaptiveKind = "god" | "leader" | "complex" | "routine"
/** Set by quota-live.ts. Until then, and while the gateway is away, quota has no say. */
export const quotaSource: { read: () => { at?: number; accounts: readonly Account[] } } = { read: () => ({ accounts: [] }) }

const KEEP_MS = 60_000, QUESTS = 60
const kept = new Map<AdaptiveKind, { at: number; tracks: Map<string, Track> }>()
export const forgetAdaptive = () => kept.clear()

/** The provider, a server or a person ended it. That is no fault of the model. */
const excused = /\b(?:limit|capacity|overload\w*|quota|server|provider|archived|stopped|paused|cancel\w*|restart\w*)\b/i

function turn(r: AgentRun | GodTurn): Outcome[] {
  if (r.ended === undefined || (r.state !== "done" && r.state !== "failed")) return []
  if (r.state === "failed" && excused.test(r.why ?? "")) return []
  return [{ model: r.model, at: r.ended, good: r.state === "done", ms: r.ended - r.started }]
}

function builds(quests: readonly Quest[]): Outcome[] {
  const byId = new Map(quests.map(q => [q.id, q]))
  return (all("task") as KeptTask[]).flatMap(t => {
    const q = byId.get(t.quest)
    if (!q || t.merge || (t.role && t.role !== "builder" && t.role !== "repair")) return []
    // Leaving the fast lane starts the task numbers again.
    const events = q.events ?? [], reset = events.findLastIndex(e => e.what === "large")
    return taskHistory(t, reset < 0 ? events : events.slice(reset + 1)).attempts.flatMap((a): Outcome[] =>
      a.model && a.ended !== undefined && (a.outcome === "done" || a.outcome === "fault")
        ? [{ model: a.model, at: a.ended, good: a.outcome === "done", ms: duration(a) }] : [])
  })
}

function outcomes(kind: AdaptiveKind): Outcome[] {
  if (kind === "god") return all("project").flatMap(p => (p.godTurns ?? []).flatMap(turn))
  const recent = all("quest").sort((a, b) => b.at - a.at).slice(0, QUESTS)
  return kind !== "leader" ? builds(recent) : recent.flatMap(q => (q.agents ?? []).filter(a => a.role === "leader").flatMap(turn))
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
  return { records: tracks(kind, now), room: (m: string) => headroom(m, quota.accounts, quota.at, now) }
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

/** Ordinary selection with its waits and limits. `keep` holds a turn of several steps on the model that began it. */
export function pickAdaptive(p: Project, tier: "god" | "leader", x: PickOptions = {}, keep?: string) {
  if (!adapts(p, tier, x.own)) return pick(p, tier, x)
  const current = tier === "god" ? p.god?.model : undefined
  return pick(p, tier, { ...x, prefer: (saved, models) => {
    const same = keep && [saved, ...models].find(m => m === keep)
    if (same) return same
    return adaptiveModel(p, tier, { saved, models, current }).model
  } })
}

/** One plain sentence for the quest or the chat when Auto left the saved model. */
function adaptiveLine(model: string, saved: string, why: string) {
  const name = (m: string) => label(splitModel(m).key, modelList().models) || m
  return `Using ${name(model)} instead of ${name(saved)}: ${why}.`
}
