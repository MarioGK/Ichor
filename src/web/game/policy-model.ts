import type { Change } from "../../capabilities/types.ts"
import { MODEL_SPEC_RE, modelRouteAllowed } from "../../model-list.ts"
import type { PolicyEvidence, PolicyTerms, PolicyView } from "../../policy-protocol.ts"

export const PARTY_ACTION_ID = "setting.god.models.party"
export const FALLBACK_ACTION_ID = "setting.god.models.fallback"
export const FALLBACK_ASK_VALUE = "ask"

export type PolicyChoiceKind = "replace" | "ask"
export type PolicyTermsWithRecovery = PolicyTerms & { recoveryMs?: number }
export type PolicyEvidenceView = Omit<PolicyEvidence, "replacement"> & { replacement?: string }

export function replacements(primary: string, allowed: readonly string[] = []) {
  return [...new Set(allowed)].filter(id => id !== primary && MODEL_SPEC_RE.test(id) && modelRouteAllowed(id))
}

export function routeAccount(route: string): string | null {
  const slash = route.indexOf("/")
  return slash > 0 ? route.slice(0, slash) : null
}

export function policyKind(terms: PolicyTerms): PolicyChoiceKind | "mixed" {
  if (!terms.actions.length) return "mixed"
  if (terms.actions.every(x => x.id === FALLBACK_ACTION_ID && x.value === FALLBACK_ASK_VALUE)) return "ask"
  if (terms.actions.every(x => x.id === PARTY_ACTION_ID && typeof x.value === "string")) return "replace"
  return "mixed"
}

export function policyTitle(terms: PolicyTerms): string {
  const kind = policyKind(terms)
  if (kind === "ask") return "Ask me fallback"
  if (kind === "replace") return "Party fallback"
  return "Standing policy"
}

export function formatPolicyChange(change: Change): string {
  if (change.id === FALLBACK_ACTION_ID && change.value === FALLBACK_ASK_VALUE) {
    return "Workspace fallback → Ask me"
  }
  if (change.id === PARTY_ACTION_ID && typeof change.value === "string") {
    const account = routeAccount(change.value)
    return account ? `Party model → ${change.value} (${account})` : `Party model → ${change.value}`
  }
  return `${change.id} → ${JSON.stringify(change.value)}`
}

export function sustained(terms: PolicyTerms): number | undefined {
  return terms.conditions.find(c => c.kind === "partyQuotaExhausted")?.sustainedMs
}

export function recoveryWindow(terms: PolicyTerms): number | undefined {
  const value = (terms as PolicyTermsWithRecovery).recoveryMs
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "Not set"
  if (ms > 0 && ms % 86_400_000 === 0) return ms / 86_400_000 + " d"
  if (ms > 0 && ms % 3_600_000 === 0) return ms / 3_600_000 + " h"
  if (ms > 0 && ms % 60_000 === 0) return ms / 60_000 + " min"
  return ms + " ms"
}

export type PolicyDraftForm = {
  policyId?: string
  expectedRevision?: number
  originalKind?: PolicyChoiceKind | "mixed"
  kind: PolicyChoiceKind
  workspaceId: string
  sustainedMinutes: string
  recoveryMinutes: string
  actionCap: string
  budgetLimit: string
  cooldownMinutes: string
  durationHours: string
  selectedRouteIds: string[]
}

export function emptyDraftForm(policy?: PolicyView, defaultKind: PolicyChoiceKind = "replace"): PolicyDraftForm {
  const terms = policy?.terms
  const kind = terms ? policyKind(terms) : defaultKind
  const rec = terms ? recoveryWindow(terms) : undefined
  return {
    policyId: policy?.id,
    expectedRevision: policy?.revision,
    originalKind: terms ? kind : undefined,
    kind: kind === "ask" ? "ask" : "replace",
    workspaceId: terms?.project ?? "",
    sustainedMinutes: terms ? String((sustained(terms) ?? 0) / 60_000) : "",
    recoveryMinutes: rec ? String(rec / 60_000) : "",
    actionCap: terms ? String(terms.maxActions) : "",
    budgetLimit: terms ? String(terms.budget.changes) : "",
    cooldownMinutes: terms ? String(terms.cooldownMs / 60_000) : "",
    durationHours: terms ? String(terms.durationMs / 3_600_000) : "",
    selectedRouteIds: terms?.actions.flatMap(x => x.id === PARTY_ACTION_ID && typeof x.value === "string" ? [x.value] : []) ?? [],
  }
}

export function buildPolicyTerms(form: PolicyDraftForm): PolicyTermsWithRecovery {
  const sustainedMs = Math.round(Number(form.sustainedMinutes) * 60_000)
  const recoveryText = form.recoveryMinutes.trim()
  const base: PolicyTermsWithRecovery = {
    project: form.workspaceId,
    conditions: form.kind === "ask"
      ? [{ kind: "partyQuotaExhausted", sustainedMs }]
      : [
          { kind: "partyQuotaExhausted", sustainedMs },
          { kind: "replacementAvailable" },
        ],
    actions: form.kind === "ask"
      ? [{ id: FALLBACK_ACTION_ID, value: FALLBACK_ASK_VALUE }]
      : form.selectedRouteIds.map(value => ({ id: PARTY_ACTION_ID, value })),
    maxActions: Number(form.actionCap),
    budget: { changes: Number(form.budgetLimit), usdCents: 0 },
    cooldownMs: Math.round(Number(form.cooldownMinutes) * 60_000),
    durationMs: Math.round(Number(form.durationHours) * 3_600_000),
  }
  if (recoveryText !== "") {
    base.recoveryMs = Math.round(Number(recoveryText) * 60_000)
  }
  return base
}

export function validateDraftForm(form: PolicyDraftForm, routes: readonly string[]): string[] {
  const t = buildPolicyTerms(form)
  const missing: string[] = []
  const valid = (n: number, max: number, min = 1) => Number.isSafeInteger(n) && n >= min && n <= max
  if (!t.project) missing.push("Choose this workspace.")
  if (!valid(sustained(t) ?? 0, 30 * 86_400_000)) missing.push("Set a positive exhaustion period up to 30 days.")
  if (form.recoveryMinutes.trim() !== "" && !valid(t.recoveryMs ?? 0, 30 * 86_400_000)) {
    missing.push("Set a positive recovery window up to 30 days, or leave it blank.")
  }
  if (!valid(t.maxActions, 1000)) missing.push("Allow 1–1000 actions.")
  if (!form.budgetLimit || !valid(t.budget.changes, 1000, 0)) missing.push("Budget 0–1000 changes.")
  if (!valid(t.cooldownMs, 365 * 86_400_000)) missing.push("Set a positive cooldown up to 365 days.")
  if (!valid(t.durationMs, 365 * 86_400_000)) missing.push("Set a positive duration up to 365 days.")
  if (form.kind === "replace") {
    if (!valid(t.actions.length, 20) || form.selectedRouteIds.some(id => !routes.includes(id))) {
      missing.push("Select 1–20 permitted replacements and remove any unavailable choices.")
    }
  }
  return missing
}

export function reservationSummary(policy: PolicyView) {
  const history = policy.history
  const totalReserved = history.filter(h => h.action === "reserve").length
  const settledVerified = history.filter(h => h.action === "settle" && h.result === "verified").length
  const settledConflicted = history.filter(h => h.action === "settle" && h.result === "conflicted").length
  const uncertain = history.filter(h => h.action === "settle" && h.result === "uncertain").length
  const pendingReconciliation = Math.max(0, totalReserved - settledVerified - settledConflicted)
  return { totalReserved, settledVerified, settledConflicted, uncertain, pendingReconciliation }
}

export function detectConflicts(views: readonly PolicyView[]): Map<string, string[]> {
  const result = new Map<string, string[]>()
  const live = views.filter(v => v.status !== "revoked" && v.status !== "expired")
  const add = (id: string, note: string) => {
    const list = result.get(id) ?? []
    if (!list.includes(note)) list.push(note)
    result.set(id, list)
  }
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i]!, b = live[j]!
      if (a.terms.project !== b.terms.project) continue
      const ka = policyKind(a.terms), kb = policyKind(b.terms)
      if (a.status === "paused" && b.status === "paused") continue
      if (ka !== kb) {
        const noteA = `Conflicts with ${policyTitle(b.terms)} (${b.id.slice(0, 8)}, ${b.status}). Pause or revoke one policy before authorizing overlapping automation.`
        const noteB = `Conflicts with ${policyTitle(a.terms)} (${a.id.slice(0, 8)}, ${a.status}). Pause or revoke one policy before authorizing overlapping automation.`
        add(a.id, noteA)
        add(b.id, noteB)
      } else {
        const overlap = ka === "ask" || a.terms.actions.some(x => b.terms.actions.some(y => y.id === x.id && y.value === x.value))
        if (overlap) {
          const noteA = `Overlaps with ${policyTitle(b.terms)} (${b.id.slice(0, 8)}, ${b.status}). Cooldown, episode tracking and pause/revoke are enforced per policy.`
          const noteB = `Overlaps with ${policyTitle(a.terms)} (${a.id.slice(0, 8)}, ${a.status}). Cooldown, episode tracking and pause/revoke are enforced per policy.`
          add(a.id, noteA)
          add(b.id, noteB)
        }
      }
    }
  }
  return result
}

const draftStorageKey = (actorId: string, projectId: string) =>
  `ichor.policyDraft.${encodeURIComponent(actorId)}.${encodeURIComponent(projectId)}`

export function saveDraftToStorage(actorId: string, projectId: string, form: PolicyDraftForm): void {
  try {
    sessionStorage.setItem(draftStorageKey(actorId, projectId), JSON.stringify(form))
  } catch { /* Private mode or storage unavailable. */ }
}

export function clearSavedDraft(actorId: string, projectId: string): void {
  try {
    sessionStorage.removeItem(draftStorageKey(actorId, projectId))
  } catch { /* Private mode or storage unavailable. */ }
}

export function loadSavedDraft(actorId: string, projectId: string): PolicyDraftForm | undefined {
  try {
    const raw = sessionStorage.getItem(draftStorageKey(actorId, projectId))
    if (!raw) return undefined
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    if (parsed.kind !== "replace" && parsed.kind !== "ask") return undefined
    if (typeof parsed.workspaceId !== "string" || !Array.isArray(parsed.selectedRouteIds)) return undefined
    return {
      policyId: typeof parsed.policyId === "string" ? parsed.policyId : undefined,
      expectedRevision: typeof parsed.expectedRevision === "number" ? parsed.expectedRevision : undefined,
      originalKind: parsed.originalKind === "replace" || parsed.originalKind === "ask" || parsed.originalKind === "mixed"
        ? parsed.originalKind : undefined,
      kind: parsed.kind,
      workspaceId: parsed.workspaceId,
      sustainedMinutes: typeof parsed.sustainedMinutes === "string" ? parsed.sustainedMinutes : "",
      recoveryMinutes: typeof parsed.recoveryMinutes === "string" ? parsed.recoveryMinutes : "",
      actionCap: typeof parsed.actionCap === "string" ? parsed.actionCap : "",
      budgetLimit: typeof parsed.budgetLimit === "string" ? parsed.budgetLimit : "",
      cooldownMinutes: typeof parsed.cooldownMinutes === "string" ? parsed.cooldownMinutes : "",
      durationHours: typeof parsed.durationHours === "string" ? parsed.durationHours : "",
      selectedRouteIds: parsed.selectedRouteIds.filter((x: unknown): x is string => typeof x === "string"),
    }
  } catch {
    return undefined
  }
}
