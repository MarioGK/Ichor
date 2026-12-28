import type { Change } from "./capabilities/types.ts"

export type PolicyCondition =
  | { kind: "partyQuotaExhausted"; sustainedMs: number }
  | { kind: "replacementAvailable" }
export type PolicyBudget = { changes: number; usdCents: 0 }
export type PolicyTerms = {
  project: string
  conditions: PolicyCondition[]
  actions: Change[]
  maxActions: number
  budget: PolicyBudget
  cooldownMs: number
  recoveryMs?: number
  durationMs: number
}
export type PolicyEvidence = {
  exhaustedSince: number
  observedAt: number
  model: string
  replacement?: string
}
export type PolicyReview = { id: string; revision: number; terms: PolicyTerms; at: number }
export type PolicyResult = "verified" | "conflicted" | "uncertain"
export type PolicyHistory = {
  action: PolicyCommand["action"] | "reserve" | "settle"
  at: number
  revision: number
  operationId?: string
  change?: Change
  evidence?: PolicyEvidence
  result?: PolicyResult | "pending"
}
export type PolicyView = {
  id: string
  revision: number
  terms: PolicyTerms
  status: "draft" | "reviewed" | "active" | "paused" | "expired" | "revoked"
  review: PolicyReview | null
  authorizedAt: number | null
  expiresAt: number | null
  remaining: PolicyBudget & { actions: number }
  nextAllowedAt: number | null
  evidence: PolicyEvidence | null
  history: PolicyHistory[]
}

type Existing = { id: string; revision: number }
export type PolicyCommand = { project: string; requestId: string } & (
  | { action: "inspect"; id?: string }
  | { action: "draft"; terms: PolicyTerms }
  | Existing & { action: "edit"; terms: PolicyTerms }
  | Existing & { action: "review" }
  | Existing & { action: "authorize"; reviewId: string }
  | Existing & { action: "pause" }
  | Existing & { action: "revoke" }
  | Existing & { action: "undo"; operationId: string }
)
export type PolicyReply =
  | { ok: true; views: PolicyView[]; result?: string }
  | { ok: false; views: PolicyView[]; refusal: string }
