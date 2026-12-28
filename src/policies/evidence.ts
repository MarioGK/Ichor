import { requireAdmin } from "../admin/input.ts"
import { canRun, modelList } from "../catalog.ts"
import { capacityUntil } from "../model-capacity.ts"
import { CATALOG_FRESH_MS, splitModel } from "../model-list.ts"
import { allowedFor, limitUntil } from "../models.ts"
import type { PolicyEvidence, PolicyTerms } from "../policy-protocol.ts"
import { looksSecret } from "../secret.ts"
import { place } from "../servers.ts"
import { get } from "../store.ts"
import type { Project } from "../types.ts"
import { freshnessMs, partyQuota } from "./quota.ts"

const issued = new WeakMap<PolicyEvidence, { project: string; reading: NonNullable<ReturnType<typeof partyQuota>> }>()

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

function replacementReady(p: Project, target: string) {
  return !looksSecret(target) && splitModel(target).key !== splitModel(p.models.party).key &&
    allowedFor(p, "party").includes(target) && available(p, target, Date.now())
}

/** Bind a reservation to the original report and workspace revision. */
export function observePolicy(project: string, replacement?: string): Readonly<PolicyEvidence> | undefined {
  const p = get("project", project), reading = partyQuota(project)
  if (!p || !reading?.exhausted || looksSecret(reading.model)) return
  if (replacement === undefined ? p.fallback === "ask" : !replacementReady(p, replacement)) return
  const evidence = Object.freeze({ exhaustedSince: reading.since, observedAt: reading.at, model: reading.model,
    ...(replacement !== undefined && { replacement }) })
  issued.set(evidence, { project, reading })
  return evidence
}

export function checkEvidence(e: PolicyEvidence, project: string, target: unknown, terms: PolicyTerms) {
  const proof = issued.get(e), p = get("project", project)
  requireAdmin(proof && proof.project === project && p && e.model === p.models.party &&
    proof.reading === partyQuota(project))
  const condition = terms.conditions.find(c => c.kind === "partyQuotaExhausted")
  requireAdmin(terms.project === project && condition && e.observedAt - e.exhaustedSince >= condition.sustainedMs)
  if (e.replacement === undefined) {
    requireAdmin(target === "ask" && p.fallback !== "ask" && terms.conditions.length === 1 &&
      terms.actions.some(x => x.id === "setting.god.models.fallback" && x.value === target))
  } else {
    requireAdmin(typeof e.replacement === "string" && e.replacement === target &&
      terms.conditions.some(c => c.kind === "replacementAvailable") &&
      terms.actions.some(x => x.id === "setting.god.models.party" && x.value === target) &&
      replacementReady(p, e.replacement))
  }
}
