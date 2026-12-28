import { requireAdmin } from "../admin/input.ts"
import { canRun, modelList } from "../catalog.ts"
import { capacityUntil } from "../model-capacity.ts"
import { CATALOG_FRESH_MS, splitModel } from "../model-list.ts"
import { allowedFor, limitUntil } from "../models.ts"
import type { PolicyEvidence, PolicyTerms } from "../policy-protocol.ts"
import { looksSecret } from "../secret.ts"
import { place } from "../servers.ts"
import { documentRevision, get } from "../store.ts"
import type { Project } from "../types.ts"

const freshnessMs = 60_000
type Sample = { since: number; last: number; until: number; revision: number }
const samples = new Map<string, Sample>()
const issued = new WeakMap<PolicyEvidence, { project: string; sample: Sample }>()

function available(p: Project, target: string, now: number) {
  if (limitUntil(target, now) || (capacityUntil(target) ?? 0) > now) return false
  const catalog = modelList(now), { key, level } = splitModel(target)
  const route = catalog.models.find(m => m.key === key)
  if (!route) return false
  // Ask only. No placement claim, waiting demand, rental or provider call.
  const result = place(p, undefined, target, s => {
    if (!s.load?.online || s.load.at > now || now - s.load.at > freshnessMs) return false
    const listing = catalog.servers.find(row => row.id === s.id)
    const at = listing?.goodAt ?? listing?.at
    const option = route.servers.find(row => row.id === s.id)
    return !!(listing?.ok && at && at <= now && now - at < CATALOG_FRESH_MS &&
      option?.can && option.listed === true && !(option.until && option.until > now) &&
      (!level || (option.levels ?? route.levels).includes(level)) && canRun(s, target))
  }, true)
  return !("full" in result)
}

/** Sample on each evaluator tick (at most a minute apart). Loss of continuity,
 * a workspace write or restart starts the sustained interval over. Only the
 * original in-process observation can accompany a reservation. */
export function observePolicy(project: string, replacement: string): Readonly<PolicyEvidence> | undefined {
  const p = get("project", project), now = Date.now()
  const until = p && limitUntil(p.models.party, now)
  if (!p || p.archived || !until) { samples.delete(project); return }
  const revision = documentRevision("project", project)
  let sample = samples.get(project)
  if (!sample || sample.revision !== revision || sample.until !== until ||
    now < sample.last || now - sample.last > freshnessMs) {
    sample = { since: now, last: now, until, revision }
    samples.set(project, sample)
  }
  sample.last = now
  const model = p.models.party
  if (replacement === model || !allowedFor(p, "party").includes(replacement) ||
    looksSecret(model) || looksSecret(replacement) || !available(p, replacement, now)) return
  const evidence = Object.freeze({ exhaustedSince: sample.since, observedAt: now, model, replacement })
  issued.set(evidence, { project, sample })
  return evidence
}

export function checkEvidence(e: PolicyEvidence, project: string, target: unknown, terms: PolicyTerms) {
  const now = Date.now(), proof = issued.get(e), p = get("project", project)
  requireAdmin(proof && proof.project === project && samples.get(project) === proof.sample &&
    p && !p.archived && documentRevision("project", project) === proof.sample.revision &&
    e.model === p.models.party && typeof e.replacement === "string" && e.replacement === target && e.observedAt <= now &&
    now - e.observedAt <= freshnessMs && limitUntil(e.model, now) === proof.sample.until &&
    available(p, e.replacement, now))
  const condition = terms.conditions.find(c => c.kind === "partyQuotaExhausted")
  requireAdmin(terms.project === project && condition && terms.conditions.some(c => c.kind === "replacementAvailable") &&
    e.observedAt - e.exhaustedSince >= condition.sustainedMs)
}
