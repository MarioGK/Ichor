import type { Change, Scope } from "./capabilities/types.ts"

export type AdminRequest = {
  requestId: string
  changes: readonly Change[]
  previewId?: string
}

export type AdminItem = {
  id: string
  target?: string
  scope: Scope
  title: string
  status: "preview" | "skipped" | "verified" | "conflict" | "uncertain" | "blocked" | "pending"
  before?: unknown
  proposed?: unknown
  after?: unknown
  consequences: readonly string[]
  evidence: readonly string[]
  reason: string
  link: string
  undo: boolean
}

/** Private receipt only. No context, authorizing token, journal revision or inverse. */
export type AdminResult = {
  presentation?: {
    workspaceName?: string
    kind?: "answer" | "clarification" | "comparison" | "change"
    message?: string
  }
  requestId: string
  operationId?: string
  previewId?: string
  expiresAt?: number
  status: "preview" | "confirmation" | "verified" | "partial" | "blocked" | "conflict" | "uncertain" | "pending" | "cancelled"
  items: AdminItem[]
  reason: string
  undo: boolean
}
