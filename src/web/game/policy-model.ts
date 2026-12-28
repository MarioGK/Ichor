/**
 * Pure policy protocol types, validation, status guides, diffing, freshness,
 * and Undo eligibility helpers for Settings → Routines and care → Standing policies.
 * Zero DOM or React dependencies so UI and isolated tests share the exact rules.
 *
 * Compatible with task 1 PolicyCommand / PolicyReply / PolicyView and task 3
 * private `kind: "policy"` frames without modifying shared socket types.
 */
import { looksSecret } from "../../secret.ts"

export type PolicyStatus =
  | "inactive"
  | "draft"
  | "god_draft"
  | "review_required"
  | "authorizing"
  | "active"
  | "paused"
  | "revoked"
  | "expired"
  | "pending"
  | "conflict"
  | "stale"
  | "error"

export type PolicyTone = "you" | "done" | "run" | "wait" | "bad" | "calm"

export type EvidenceMetric =
  | "quota_exhausted"
  | "rate_limited"
  | "latency_ms"
  | "error_rate"
  | "queue_wait_ms"

export type EvidenceOperator = "gte" | "gt" | "lte" | "lt" | "eq"

export type PolicyCondition = {
  metric: EvidenceMetric | ""
  operator: EvidenceOperator | ""
  threshold: string
  sustainedMs: number | null
}

export type PolicyRouteOption = {
  id: string
  model: string
  account: string
  effort: string
  label?: string
  available: boolean
  why?: string
}

export type PolicyAction = {
  kind: "switch_party_route"
  routes: readonly PolicyRouteOption[]
  preserveAngel: true
}

export type PolicyBudget = {
  limit: number | null
  units: string
  reserved: number
  used: number
  remaining: number
}

export type PolicyLimits = {
  actionCap: number | null
  actionsUsed: number
  actionsReserved: number
  actionsRemaining: number
  cooldownMs: number | null
  durationMs: number | null
  budget: PolicyBudget
}

export type PolicyEvidence = {
  summary: string
  metric?: EvidenceMetric
  value?: string
  observedAt?: number
  maxAgeMs?: number
  source?: string
}

export type PolicyTerms = {
  workspaceId: string
  workspaceName?: string
  condition: PolicyCondition
  action: PolicyAction
  actionCap: number | null
  budgetLimit: number | null
  budgetUnits: string
  cooldownMs: number | null
  durationMs: number | null
}

export type PolicyDiffLine = {
  field: string
  before: string
  after: string
}

export type PolicyReview = {
  reviewId: string
  policyId: string
  revision: string
  terms: PolicyTerms
  consequences: readonly string[]
  differences: readonly PolicyDiffLine[]
  expiresAt: number
  stale?: boolean
  staleReason?: string
}

export type PolicyView = {
  id: string
  title: string
  origin: "owner" | "god"
  status: PolicyStatus
  revision: string
  workspaceId: string
  workspaceName?: string
  actorId: string
  summary?: string
  terms: PolicyTerms
  limits: PolicyLimits
  evidence?: PolicyEvidence
  nextEligibleAt?: number
  authorizedAt?: number
  expiresAt?: number
  pausedAt?: number
  revokedAt?: number
  updatedAt: number
  pendingAction?: "save" | "review" | "authorize" | "pause" | "resume" | "revoke" | "undo"
  lastError?: string
  review?: PolicyReview
}

export type PolicyHistoryEntry = {
  id: string
  policyId: string
  policyTitle: string
  actorId: string
  origin: "owner" | "god" | "policy"
  workspaceId: string
  at: number
  reason: string
  evidence?: string
  before: string
  after: string
  result: "applied" | "verified" | "paused" | "revoked" | "undone" | "conflict" | "refused" | "uncertain" | "pending"
  canUndo: boolean
  undoReason?: string
  undoRevision?: string
  undoneAt?: number
}

export type PolicyWorkspaceOption = {
  id: string
  name: string
}

export type PolicyCommand = {
  project: string
  requestId: string
} & (
  | { kind: "list" }
  | { kind: "save_draft"; policyId?: string; title: string; terms: PolicyTerms; expectedRevision?: string }
  | { kind: "request_review"; policyId: string; expectedRevision: string }
  | { kind: "authorize"; policyId: string; reviewId: string; revision: string }
  | { kind: "pause"; policyId: string; expectedRevision: string }
  | { kind: "resume"; policyId: string; expectedRevision: string }
  | { kind: "revoke"; policyId: string; expectedRevision: string }
  | { kind: "undo"; historyId: string; policyId: string; revision?: string }
)

export type PolicyReply = {
  kind: "policy"
  actorId?: string
  project: string
  requestId: string
  ok: boolean
  reason?: string
  conflict?: boolean
  stale?: boolean
  status?: PolicyStatus
  policies?: readonly PolicyView[]
  policy?: PolicyView
  review?: PolicyReview
  history?: readonly PolicyHistoryEntry[]
  routes?: readonly PolicyRouteOption[]
  updatedAt?: number
}

export type PolicySnapshot = {
  actorId?: string
  project?: string
  authorized: boolean
  connected: boolean
  stale?: boolean
  accessLostReason?: string
  policies: readonly PolicyView[]
  history: readonly PolicyHistoryEntry[]
  routes: readonly PolicyRouteOption[]
  updatedAt?: number
  error?: string
}

export type PolicySendResult = {
  ok: boolean
  why?: string
  offline?: boolean
  conflict?: boolean
  stale?: boolean
  review?: PolicyReview
  policy?: PolicyView
}

export type PolicySubscribe = (
  listener: (snapshot: PolicySnapshot) => void,
  scope?: { project?: string; actorId?: string },
) => () => void

export type PolicySend = (command: PolicyCommand) => Promise<PolicySendResult>

export type PolicyDraftForm = {
  policyId?: string
  expectedRevision?: string
  title: string
  workspaceId: string
  metric: EvidenceMetric | ""
  operator: EvidenceOperator | ""
  threshold: string
  sustainedMinutes: string
  selectedRouteIds: string[]
  actionCap: string
  budgetLimit: string
  budgetUnits: string
  cooldownMinutes: string
  durationHours: string
}

export const EMPTY_POLICY_SNAPSHOT: PolicySnapshot = {
  authorized: false,
  connected: false,
  policies: [],
  history: [],
  routes: [],
}

export const METRIC_LABELS: Record<EvidenceMetric, string> = {
  quota_exhausted: "Quota exhausted",
  rate_limited: "Rate limited",
  latency_ms: "Response latency (ms)",
  error_rate: "Error rate (%)",
  queue_wait_ms: "Queue wait (ms)",
}

export const OPERATOR_LABELS: Record<EvidenceOperator, string> = {
  gte: "at least (≥)",
  gt: "greater than (>)",
  lte: "at most (≤)",
  lt: "less than (<)",
  eq: "equals (=)",
}

export const STANDING_POLICY_CONSEQUENCES: readonly string[] = [
  "God may only run the exact allowed action with the exact listed Party routes.",
  "The Angel model and manual overrides are always preserved.",
  "No policy may expand itself, grant permissions, spend money, touch keys, change sign-in, delete owner data, or bypass protected approvals.",
  "Any edit stops existing authority immediately until you review and authorize the new terms.",
]

export function safePolicyText(value: unknown, fallback = "Unavailable", maxLen = 240): string {
  if (typeof value !== "string") return fallback
  if (!value.length) return fallback
  if (looksSecret(value)) return "Hidden for safety"
  return value.length > maxLen ? `${value.slice(0, maxLen)}…` : value
}

export function formatPolicyRoute(route: Pick<PolicyRouteOption, "model" | "account" | "effort">): string {
  const parts = [route.model]
  if (route.account) parts.push(`account ${route.account}`)
  if (route.effort) parts.push(`effort ${route.effort}`)
  return parts.join(" · ")
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return "Not set"
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`
  const mins = Math.round(ms / 60_000)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours < 48) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
}

export function formatRemainingTime(until: number | undefined, now = Date.now()): { expired: boolean; text: string } {
  if (until === undefined || !Number.isFinite(until)) return { expired: true, text: "Not set" }
  const left = until - now
  if (left <= 0) return { expired: true, text: "Expired" }
  return { expired: false, text: formatDurationMs(left) }
}

export function formatNextEligible(nextEligibleAt: number | undefined, now = Date.now()): string {
  if (nextEligibleAt === undefined || !Number.isFinite(nextEligibleAt)) return "Eligible when evidence matches"
  const left = nextEligibleAt - now
  if (left <= 0) return "Eligible now"
  return `In ${formatDurationMs(left)}`
}

export function evidenceFreshness(
  evidence: PolicyEvidence | undefined,
  now = Date.now(),
): { state: "fresh" | "stale" | "unknown"; label: string; tone: PolicyTone } {
  if (!evidence || evidence.observedAt === undefined || !Number.isFinite(evidence.observedAt)) {
    return { state: "unknown", label: "Evidence unknown", tone: "calm" }
  }
  const age = Math.max(0, now - evidence.observedAt)
  const maxAge = evidence.maxAgeMs && evidence.maxAgeMs > 0 ? evidence.maxAgeMs : 5 * 60_000
  if (age > maxAge) {
    return { state: "stale", label: `Stale (${formatDurationMs(age)} old)`, tone: "you" }
  }
  return { state: "fresh", label: `Fresh (${age < 60_000 ? "just now" : `${formatDurationMs(age)} ago`})`, tone: "done" }
}

export function policyStatusGuide(status: PolicyStatus): {
  label: string
  tone: PolicyTone
  explanation: string
} {
  switch (status) {
    case "active":
      return { label: "Active", tone: "run", explanation: "Authorized to act within the reviewed limits and budget." }
    case "paused":
      return { label: "Paused", tone: "wait", explanation: "Authority is halted. No actions run until you resume or re-authorize." }
    case "revoked":
      return { label: "Revoked", tone: "bad", explanation: "Authority was permanently stopped. Review and authorize anew to use it again." }
    case "expired":
      return { label: "Expired", tone: "calm", explanation: "Duration ended. Authority is inactive until reviewed and authorized again." }
    case "god_draft":
      return { label: "God draft", tone: "you", explanation: "Suggested by God. Inactive until you edit, review, and explicitly authorize it." }
    case "draft":
      return { label: "Draft", tone: "calm", explanation: "Not authorized. Complete all terms and open the immutable review." }
    case "review_required":
      return { label: "Needs review", tone: "you", explanation: "Terms changed. Existing authority stopped until you review and authorize." }
    case "authorizing":
      return { label: "Authorizing…", tone: "wait", explanation: "Waiting for server confirmation of the reviewed terms." }
    case "pending":
      return { label: "Pending…", tone: "wait", explanation: "Request sent. Waiting for verified server state before updating." }
    case "conflict":
      return { label: "Conflict", tone: "bad", explanation: "Another edit or update landed first. Refresh before continuing." }
    case "stale":
      return { label: "Stale", tone: "you", explanation: "The review or terms are out of date. Refresh to inspect the latest state." }
    case "error":
      return { label: "Error", tone: "bad", explanation: "The last request was refused. Existing terms were preserved." }
    case "inactive":
    default:
      return { label: "Inactive", tone: "calm", explanation: "No standing authority is active." }
  }
}

export function canStopPolicy(status: PolicyStatus): boolean {
  return status === "active" || status === "paused" || status === "authorizing" || status === "pending"
}

export function canPausePolicy(status: PolicyStatus): boolean {
  return status === "active"
}

export function canResumePolicy(status: PolicyStatus): boolean {
  return status === "paused"
}

export function canUndoPolicyHistory(
  entry: PolicyHistoryEntry,
  ctx: { actorId?: string; project?: string; authorized: boolean; connected: boolean },
): { allowed: boolean; reason: string } {
  if (!ctx.authorized) return { allowed: false, reason: "Owner access is required to undo." }
  if (!ctx.connected) return { allowed: false, reason: "Reconnect to undo this change." }
  if (!ctx.actorId || entry.actorId !== ctx.actorId) return { allowed: false, reason: "Only your account can undo this entry." }
  if (ctx.project && entry.workspaceId && entry.workspaceId !== ctx.project) {
    return { allowed: false, reason: "Switch to that workspace to undo this entry." }
  }
  if (entry.undoneAt || entry.result === "undone") return { allowed: false, reason: "Already undone." }
  if (entry.result === "conflict") return { allowed: false, reason: "Newer edit preserved; review before changing." }
  if (entry.result === "pending" || entry.result === "uncertain") return { allowed: false, reason: "Wait for verified state first." }
  if (entry.result === "refused") return { allowed: false, reason: "Nothing was applied." }
  if (!entry.canUndo) return { allowed: false, reason: entry.undoReason || "Undo is unavailable for this entry." }
  return { allowed: true, reason: "Restore the previous value if no newer edit conflicts." }
}

/** Creates an intentionally empty draft so authorization terms are never silently pre-filled. */
export function emptyDraftForm(policy?: PolicyView): PolicyDraftForm {
  if (!policy) {
    return {
      title: "",
      workspaceId: "",
      metric: "",
      operator: "",
      threshold: "",
      sustainedMinutes: "",
      selectedRouteIds: [],
      actionCap: "",
      budgetLimit: "",
      budgetUnits: "",
      cooldownMinutes: "",
      durationHours: "",
    }
  }
  const { terms } = policy
  return {
    policyId: policy.id,
    expectedRevision: policy.revision,
    title: policy.title,
    workspaceId: terms.workspaceId,
    metric: terms.condition.metric,
    operator: terms.condition.operator,
    threshold: terms.condition.threshold,
    sustainedMinutes: terms.condition.sustainedMs ? String(Math.round(terms.condition.sustainedMs / 60_000)) : "",
    selectedRouteIds: terms.action.routes.map(r => r.id),
    actionCap: terms.actionCap !== null ? String(terms.actionCap) : "",
    budgetLimit: terms.budgetLimit !== null ? String(terms.budgetLimit) : "",
    budgetUnits: terms.budgetUnits,
    cooldownMinutes: terms.cooldownMs ? String(Math.round(terms.cooldownMs / 60_000)) : "",
    durationHours: terms.durationMs ? String(Math.round((terms.durationMs / 3_600_000) * 100) / 100) : "",
  }
}

export function validateDraftForm(form: PolicyDraftForm, routes: readonly PolicyRouteOption[]): string[] {
  const missing: string[] = []
  if (!form.title.trim()) missing.push("Policy name")
  if (!form.workspaceId.trim()) missing.push("Workspace")
  if (!form.metric) missing.push("Evidence signal")
  if (!form.operator) missing.push("Comparison operator")
  if (!form.threshold.trim()) missing.push("Evidence threshold")
  const sustained = Number(form.sustainedMinutes)
  if (!form.sustainedMinutes.trim() || !Number.isFinite(sustained) || sustained <= 0) missing.push("Sustained duration (minutes)")
  const selected = routes.filter(r => form.selectedRouteIds.includes(r.id) && r.available)
  if (!selected.length) missing.push("At least one available Party route (model, account and effort)")
  const cap = Number(form.actionCap)
  if (!form.actionCap.trim() || !Number.isInteger(cap) || cap <= 0) missing.push("Action cap (whole number > 0)")
  const budget = Number(form.budgetLimit)
  if (!form.budgetLimit.trim() || !Number.isFinite(budget) || budget <= 0) missing.push("Budget amount (> 0)")
  if (!form.budgetUnits.trim()) missing.push("Budget units")
  const cooldown = Number(form.cooldownMinutes)
  if (!form.cooldownMinutes.trim() || !Number.isFinite(cooldown) || cooldown <= 0) missing.push("Cooldown (minutes)")
  const duration = Number(form.durationHours)
  if (!form.durationHours.trim() || !Number.isFinite(duration) || duration <= 0) missing.push("Duration (hours)")
  return missing
}

export function buildPolicyTerms(
  form: PolicyDraftForm,
  routes: readonly PolicyRouteOption[],
  workspaces: readonly PolicyWorkspaceOption[],
): PolicyTerms {
  const ws = workspaces.find(w => w.id === form.workspaceId)
  const chosenRoutes = routes.filter(r => form.selectedRouteIds.includes(r.id) && r.available)
  return {
    workspaceId: form.workspaceId.trim(),
    workspaceName: ws?.name,
    condition: {
      metric: form.metric,
      operator: form.operator,
      threshold: form.threshold.trim(),
      sustainedMs: Math.round(Number(form.sustainedMinutes) * 60_000),
    },
    action: {
      kind: "switch_party_route",
      routes: chosenRoutes,
      preserveAngel: true,
    },
    actionCap: Math.round(Number(form.actionCap)),
    budgetLimit: Number(form.budgetLimit),
    budgetUnits: form.budgetUnits.trim(),
    cooldownMs: Math.round(Number(form.cooldownMinutes) * 60_000),
    durationMs: Math.round(Number(form.durationHours) * 3_600_000),
  }
}

export function buildPolicyDiff(before: PolicyTerms | undefined, after: PolicyTerms): PolicyDiffLine[] {
  const fmtCond = (t: PolicyTerms) =>
    `${t.condition.metric ? METRIC_LABELS[t.condition.metric] : "Unset"} ${t.condition.operator ? OPERATOR_LABELS[t.condition.operator] : ""} ${t.condition.threshold || "unset"} for ${formatDurationMs(t.condition.sustainedMs)}`.trim()
  const fmtRoutes = (t: PolicyTerms) =>
    t.action.routes.length ? t.action.routes.map(formatPolicyRoute).join("; ") : "None"
  const lines: PolicyDiffLine[] = [
    { field: "Workspace", before: before ? (before.workspaceName || before.workspaceId) : "None", after: after.workspaceName || after.workspaceId },
    { field: "Evidence condition", before: before ? fmtCond(before) : "None", after: fmtCond(after) },
    { field: "Allowed Party routes", before: before ? fmtRoutes(before) : "None", after: fmtRoutes(after) },
    { field: "Action cap", before: before?.actionCap != null ? String(before.actionCap) : "None", after: after.actionCap != null ? String(after.actionCap) : "None" },
    { field: "Budget", before: before?.budgetLimit != null ? `${before.budgetLimit} ${before.budgetUnits}` : "None", after: after.budgetLimit != null ? `${after.budgetLimit} ${after.budgetUnits}` : "None" },
    { field: "Cooldown", before: before ? formatDurationMs(before.cooldownMs) : "None", after: formatDurationMs(after.cooldownMs) },
    { field: "Duration", before: before ? formatDurationMs(before.durationMs) : "None", after: formatDurationMs(after.durationMs) },
  ]
  return before ? lines.filter(l => l.before !== l.after) : lines
}

export function sanitizePolicySnapshot(
  raw: PolicySnapshot | undefined,
  expectedActorId?: string,
  expectedProject?: string,
): PolicySnapshot {
  if (!raw || !raw.authorized) {
    return {
      authorized: false,
      connected: raw?.connected ?? false,
      accessLostReason: raw?.accessLostReason,
      policies: [],
      history: [],
      routes: [],
      updatedAt: raw?.updatedAt,
      error: raw?.error,
    }
  }
  if (expectedActorId && raw.actorId && raw.actorId !== expectedActorId) {
    return {
      authorized: false,
      connected: raw.connected,
      accessLostReason: "Private policies were cleared because your account changed.",
      policies: [],
      history: [],
      routes: [],
      updatedAt: raw.updatedAt,
    }
  }
  if (expectedProject && raw.project && raw.project !== expectedProject) {
    return {
      authorized: false,
      connected: raw.connected,
      accessLostReason: "Private policies were cleared because the workspace changed.",
      policies: [],
      history: [],
      routes: [],
      updatedAt: raw.updatedAt,
    }
  }
  const actor = expectedActorId ?? raw.actorId
  const project = expectedProject ?? raw.project
  return {
    ...raw,
    actorId: actor,
    project,
    policies: raw.policies.filter(p => (!actor || p.actorId === actor) && (!project || p.workspaceId === project)),
    history: raw.history.filter(h => (!actor || h.actorId === actor) && (!project || h.workspaceId === project)),
  }
}
