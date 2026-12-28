import { validId } from "../admin/input.ts"
import { MODEL_SPEC_RE, modelRouteAllowed } from "../model-list.ts"
import type { PolicyTerms } from "../policy-protocol.ts"
import { createPrivateOnce, privateTable } from "../private-store.ts"
import { looksSecret } from "../secret.ts"

const freshness = 60_000
// Missing on pre-watcher grants. Never shorten either reviewed interval.
export function policyRecoveryMs(terms: PolicyTerms) {
  const quota = terms.conditions.find(c => c.kind === "partyQuotaExhausted")
  return terms.recoveryMs ?? Math.max(freshness, terms.cooldownMs, quota?.sustainedMs ?? 0)
}

// Only boundaries need durable writes. Restart loses proof of continuity,
// never the outstanding occurrence or its minimum recovery period.
type Boundary = { project: string; slot: number; at: number; id: string | null; recoveryMs: number }
type Sample = { at: number; model: string; exhausted: boolean; since: number; slot: number }
const namespace = "policy_episodes"
const boundaries = privateTable<Boundary>(namespace)
const samples = new Map<string, Sample>()
function latest(project: string) {
  const history = boundaries.all().filter(b => b.project === project)
  history.sort((a, b) => a.slot - b.slot)
  if (history.some((b, i) => b.slot !== i || !Number.isSafeInteger(b.at) || !Number.isSafeInteger(b.recoveryMs) ||
    b.recoveryMs <= 0 || b.id !== null && !validId(b.id))) throw Error("Incomplete policy episode history.")
  return history.at(-1)
}

function fresh(at: number) {
  if (!Number.isSafeInteger(at) || at < 0) return false
  const age = Date.now() - at
  return age >= 0 && age <= freshness
}

export async function observeEpisode(project: string, model: string, exhausted: boolean,
  observedAt: number, recoveryMs: number): Promise<string | undefined> {
  if (!validId(project) || typeof model !== "string" || !MODEL_SPEC_RE.test(model) ||
    !modelRouteAllowed(model) || looksSecret(model) || typeof exhausted !== "boolean" || !fresh(observedAt) ||
    !Number.isSafeInteger(recoveryMs) || recoveryMs <= 0 || recoveryMs > 365 * 86_400_000) {
    samples.delete(project)
    return
  }
  const last = latest(project), prior = samples.get(project)
  if (observedAt < (last?.at ?? 0) || prior && (observedAt < prior.at ||
    observedAt === prior.at && (model !== prior.model || exhausted !== prior.exhausted))) {
    samples.delete(project)
    return
  }
  const slot = last?.slot ?? -1
  const since = prior && prior.slot === slot && prior.model === model && prior.exhausted === exhausted &&
    observedAt - prior.at <= freshness ? prior.since : observedAt
  const sample = { at: observedAt, model, exhausted, since, slot }
  samples.set(project, sample)
  const minimum = Math.max(recoveryMs, last?.id ? last.recoveryMs : 0)
  if (!exhausted && (!last?.id || observedAt - since < minimum)) return
  if (exhausted && last?.id && minimum === last.recoveryMs) return last.id

  const next: Boundary = { project, slot: slot + 1, at: observedAt,
    id: exhausted ? last?.id ?? crypto.randomUUID() : null, recoveryMs: minimum }
  const winner = await createPrivateOnce(namespace, project + "." + next.slot, next)
  if (winner.id !== next.id || winner.at !== observedAt || winner.recoveryMs !== minimum ||
    latest(project)?.slot !== next.slot || samples.get(project) !== sample) return
  sample.slot = next.slot
  return winner.id ?? undefined
}

export function assertEpisode(project: string, occurrenceId: string): void {
  const last = latest(project), sample = samples.get(project)
  if (!last?.id || last.id !== occurrenceId || !sample?.exhausted || sample.slot !== last.slot || !fresh(sample.at))
    throw Error("Fresh exhaustion evidence required for this workspace.")
}

// Pre-watcher Party callers supplied their own occurrence until the first durable sample.
// Once tracking starts, even a closed episode rejects arbitrary replacement IDs.
export function assertObservedEpisode(terms: PolicyTerms, occurrenceId: string, model: string): void {
  const project = terms.project
  if (terms.recoveryMs === undefined && terms.actions[0]?.id === "setting.god.models.party" && !latest(project)) return
  assertEpisode(project, occurrenceId)
  if (samples.get(project)?.model !== model) throw Error("Party model changed since observation.")
}
