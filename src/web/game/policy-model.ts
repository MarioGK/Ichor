import type { PolicyTerms, PolicyView } from "../../policy-protocol.ts"
import { MODEL_SPEC_RE, modelRouteAllowed } from "../../model-list.ts"

export function replacements(primary: string, allowed: readonly string[] = []) {
  return [...new Set(allowed)].filter(id => id !== primary && MODEL_SPEC_RE.test(id) && modelRouteAllowed(id))
}

export function sustained(terms: PolicyTerms) {
  return terms.conditions.find(c => c.kind === "partyQuotaExhausted")?.sustainedMs
}

export function duration(ms: number) {
  if (ms % 3_600_000 === 0) return ms / 3_600_000 + " h"
  if (ms % 60_000 === 0) return ms / 60_000 + " min"
  return ms + " ms"
}

export function emptyDraftForm(policy?: PolicyView) {
  const terms = policy?.terms
  return {
    policyId: policy?.id,
    expectedRevision: policy?.revision,
    workspaceId: terms?.project ?? "",
    sustainedMinutes: terms ? String((sustained(terms) ?? 0) / 60_000) : "",
    actionCap: terms ? String(terms.maxActions) : "",
    budgetLimit: terms ? String(terms.budget.changes) : "",
    cooldownMinutes: terms ? String(terms.cooldownMs / 60_000) : "",
    durationHours: terms ? String(terms.durationMs / 3_600_000) : "",
    selectedRouteIds: terms?.actions.flatMap(x => typeof x.value === "string" ? [x.value] : []) ?? [],
  }
}
export type PolicyDraftForm = ReturnType<typeof emptyDraftForm>

export function buildPolicyTerms(form: PolicyDraftForm): PolicyTerms {
  return {
    project: form.workspaceId,
    conditions: [
      { kind: "partyQuotaExhausted", sustainedMs: Math.round(Number(form.sustainedMinutes) * 60_000) },
      { kind: "replacementAvailable" },
    ],
    actions: form.selectedRouteIds.map(value => ({ id: "setting.god.models.party", value })),
    maxActions: Number(form.actionCap),
    budget: { changes: Number(form.budgetLimit), usdCents: 0 },
    cooldownMs: Math.round(Number(form.cooldownMinutes) * 60_000),
    durationMs: Math.round(Number(form.durationHours) * 3_600_000),
  }
}

export function validateDraftForm(form: PolicyDraftForm, routes: readonly string[]) {
  const t = buildPolicyTerms(form)
  const missing: string[] = []
  const valid = (n: number, max: number, min = 1) => Number.isSafeInteger(n) && n >= min && n <= max
  if (!t.project) missing.push("Choose this workspace.")
  if (!valid(sustained(t) ?? 0, 30 * 86_400_000)) missing.push("Set a positive exhaustion period up to 30 days.")
  if (!valid(t.maxActions, 1000)) missing.push("Allow 1–1000 actions.")
  if (!form.budgetLimit || !valid(t.budget.changes, 1000, 0)) missing.push("Budget 0–1000 changes.")
  if (!valid(t.cooldownMs, 365 * 86_400_000)) missing.push("Set a positive cooldown up to 365 days.")
  if (!valid(t.durationMs, 365 * 86_400_000)) missing.push("Set a positive duration up to 365 days.")
  if (!valid(t.actions.length, 20) || form.selectedRouteIds.some(id => !routes.includes(id)))
    missing.push("Select 1–20 permitted replacements and remove any unavailable choices.")
  return missing
}
