/**
 * Pure protocol, validation, link resolution, status explanation, draft isolation,
 * and Undo eligibility helpers for the private administration surface.
 * Zero DOM or React dependencies so UI and isolated tests share the exact rules.
 */
import { looksSecret } from "../../secret.ts"

export type AdminScope = "global" | "workspace" | "quest" | "server" | "personal" | "device"
export type AdminRisk = "read" | "low" | "consequential" | "protected"
export type AdminReversibility = "none" | "undo" | "manual"

export type AdminStatus =
  | "pending_confirmation"
  | "verified"
  | "device_pending"
  | "uncertain"
  | "partial"
  | "stale"
  | "conflict"
  | "protected"
  | "manual"
  | "cancelled"
  | "failed"
  | "undone"
  | "revoked"

export type AdminTone = "you" | "done" | "run" | "wait" | "bad" | "calm"

export type AdminValueSummary = {
  label?: string
  current?: unknown
  effective?: unknown
  proposed?: unknown
  freshness?: "fresh" | "stale" | "unknown"
  unknown?: string
}

export type AdminItem = {
  id: string
  title?: string
  target?: string
  scope: AdminScope
  link?: string
  before: AdminValueSummary
  proposed: AdminValueSummary
  after?: AdminValueSummary
  consequences: readonly string[]
  conflicts?: readonly string[]
  status?: AdminStatus
  reversibility?: AdminReversibility
}

export type AdminConfirmation = {
  id: string
  previewId: string
  revision: string
  actorId: string
  workspaceId?: string
  scope: AdminScope
  risk: AdminRisk
  title: string
  summary?: string
  items: readonly AdminItem[]
  consequences: readonly string[]
  expiresAt: number
  createdAt: number
  requiresConfirmation: boolean
  link?: string
}

export type AdminPartialSummary = {
  applied: number
  failed: number
  pending: number
}

export type AdminReceipt = {
  id: string
  confirmationId?: string
  changeId?: string
  actorId: string
  workspaceId?: string
  scope: AdminScope
  title: string
  status: AdminStatus
  verified: boolean
  at: number
  items: readonly AdminItem[]
  reason?: string
  nextAction?: string
  canUndo: boolean
  undoReason?: string
  undoRevision?: string
  undoneAt?: number
  link?: string
  policyId?: string
  deviceId?: string
  partialSummary?: AdminPartialSummary
}

export type AdminSnapshot = {
  actorId?: string
  workspaceId?: string
  authorized: boolean
  accessLostReason?: string
  confirmations: readonly AdminConfirmation[]
  history: readonly AdminReceipt[]
  connected?: boolean
  updatedAt?: number
  error?: string
}

export type AdminAction =
  | { kind: "confirm"; id: string; previewId: string; revision: string; note?: string }
  | { kind: "cancel"; id: string; reason?: string }
  | { kind: "undo"; id: string; changeId: string; revision?: string }
  | { kind: "ack_device"; id: string; deviceId?: string }
  | { kind: "refresh" }

export type AdminSendResult =
  | { ok: true; status?: AdminStatus; message?: string }
  | { ok: false; why: string; offline?: boolean; status?: AdminStatus }

export type AdminSubscribe = (
  listener: (snapshot: AdminSnapshot) => void,
  scope?: { workspaceId?: string; actorId?: string },
) => () => void

export type AdminSend = (action: AdminAction) => Promise<AdminSendResult>

export type AdminStatusGuide = {
  label: string
  tone: AdminTone
  explanation: string
  nextAction: string
}

export type AdminLinkContext = {
  workspaceId?: string
  authorized: boolean
  guest?: boolean
}

export type AdminUndoContext = {
  actorId?: string
  workspaceId?: string
  authorized: boolean
  connected?: boolean
}

export const EMPTY_ADMIN_SNAPSHOT: AdminSnapshot = {
  authorized: false,
  confirmations: [],
  history: [],
  connected: false,
}

const SCOPE_LABELS: Record<AdminScope, string> = {
  global: "All of Ichor",
  workspace: "This workspace",
  quest: "This quest",
  server: "Server",
  personal: "Your account",
  device: "This device",
}

export function adminScopeLabel(scope: AdminScope): string {
  return SCOPE_LABELS[scope] ?? "Scoped"
}

export function formatAdminValue(value: unknown, maxLen = 280): string {
  if (value === undefined) return "Not set"
  if (value === null) return "None"
  if (typeof value === "boolean") return value ? "On" : "Off"
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "Unknown"
  if (typeof value === "string") {
    if (!value.length) return "(empty)"
    if (looksSecret(value)) return "Hidden for safety"
    return value.length > maxLen ? `${value.slice(0, maxLen)}…` : value
  }
  try {
    const raw = JSON.stringify(value)
    if (raw === undefined) return "Unknown"
    if (looksSecret(raw)) return "Hidden for safety"
    return raw.length > maxLen ? `${raw.slice(0, maxLen)}…` : raw
  } catch {
    return "Unavailable"
  }
}

export function formatExpiry(expiresAt: number, now = Date.now()): { expired: boolean; text: string } {
  if (!Number.isFinite(expiresAt)) return { expired: true, text: "Expiry unknown" }
  const left = expiresAt - now
  if (left <= 0) return { expired: true, text: "Expired" }
  const secs = Math.ceil(left / 1000)
  if (secs < 60) return { expired: false, text: `Expires in ${secs}s` }
  const mins = Math.ceil(secs / 60)
  if (mins < 60) return { expired: false, text: `Expires in ${mins}m` }
  const hours = Math.ceil(mins / 60)
  return { expired: false, text: `Expires in ${hours}h` }
}

export function isConfirmationExpired(conf: Pick<AdminConfirmation, "expiresAt">, now = Date.now()): boolean {
  return !Number.isFinite(conf.expiresAt) || conf.expiresAt <= now
}

export function explainAdminStatus(status: AdminStatus, receipt?: Partial<AdminReceipt>): AdminStatusGuide {
  const customNext = receipt?.nextAction && !looksSecret(receipt.nextAction) ? receipt.nextAction : undefined
  const customReason = receipt?.reason && !looksSecret(receipt.reason) ? receipt.reason : undefined

  switch (status) {
    case "pending_confirmation":
      return {
        label: "Waiting for you",
        tone: "you",
        explanation: customReason ?? "Review the exact before and proposed values before anything changes.",
        nextAction: customNext ?? "Confirm to apply or Cancel to leave everything as it is.",
      }
    case "verified":
      return {
        label: "Verified",
        tone: "done",
        explanation: customReason ?? "The resulting state was checked independently after saving.",
        nextAction: customNext ?? (receipt?.canUndo ? "Use Undo if you want to revert this exact change." : "No further action needed."),
      }
    case "device_pending":
      return {
        label: "Device pending",
        tone: "you",
        explanation: customReason ?? "This setting lives only on the originating device and waits for its verified acknowledgement.",
        nextAction: customNext ?? "Acknowledge from the originating device, or open Settings there to update it directly.",
      }
    case "uncertain":
      return {
        label: "Result uncertain",
        tone: "you",
        explanation: customReason ?? "Ichor could not verify the final state after the attempt. The change may or may not have landed.",
        nextAction: customNext ?? "Refresh or View setting before trying again so nothing is duplicated.",
      }
    case "partial": {
      const p = receipt?.partialSummary
      const detail = p
        ? `${p.applied} applied, ${p.failed} failed, ${p.pending} pending.`
        : "Some steps succeeded while others did not finish."
      return {
        label: "Partially applied",
        tone: "bad",
        explanation: customReason ?? detail,
        nextAction: customNext ?? "Check each step below and View setting before retrying only what is still missing.",
      }
    }
    case "stale":
      return {
        label: "Preview stale",
        tone: "you",
        explanation: customReason ?? "The setting or quest changed since this preview was created. Nothing was applied.",
        nextAction: customNext ?? "Refresh to review the latest values before confirming again.",
      }
    case "conflict":
      return {
        label: "Changed elsewhere",
        tone: "bad",
        explanation: customReason ?? "Someone else or another update edited this value. Your manual edit was preserved.",
        nextAction: customNext ?? "Review the current value with View setting or Refresh before attempting another change.",
      }
    case "protected":
      return {
        label: "Protected step",
        tone: "wait",
        explanation: customReason ?? "This control requires direct human action in its protected screen and cannot be executed from chat.",
        nextAction: customNext ?? "Open the setting directly to review and complete it there.",
      }
    case "manual":
      return {
        label: "Manual restore",
        tone: "wait",
        explanation: customReason ?? "This change cannot be undone automatically because it requires manual restoration.",
        nextAction: customNext ?? "Open the setting link to restore the previous value by hand.",
      }
    case "cancelled":
      return {
        label: "Cancelled",
        tone: "calm",
        explanation: customReason ?? "You cancelled this preview. Nothing was changed.",
        nextAction: customNext ?? "Ask God again whenever you want a fresh preview.",
      }
    case "failed":
      return {
        label: "Not applied",
        tone: "bad",
        explanation: customReason ?? "The change could not be completed. Your draft note was kept.",
        nextAction: customNext ?? "Check the reason, refresh the state, and try again when ready.",
      }
    case "undone":
      return {
        label: "Undone",
        tone: "done",
        explanation: customReason ?? "The previous value was restored and verified.",
        nextAction: customNext ?? "No further action needed.",
      }
    case "revoked":
      return {
        label: "Access removed",
        tone: "bad",
        explanation: "Private administration details were cleared because your account or access changed.",
        nextAction: "Sign in with an authorized account or reopen an accessible workspace.",
      }
  }
}

export function canUndoReceipt(receipt: AdminReceipt, ctx: AdminUndoContext): { allowed: boolean; reason: string } {
  if (!ctx.authorized) return { allowed: false, reason: "You no longer have access to undo this change." }
  if (!ctx.actorId || receipt.actorId !== ctx.actorId) return { allowed: false, reason: "Only the account that made this change can undo it here." }
  if (ctx.workspaceId && receipt.workspaceId && receipt.workspaceId !== ctx.workspaceId) {
    return { allowed: false, reason: "Switch to that workspace to undo this change." }
  }
  if (ctx.connected === false) return { allowed: false, reason: "Reconnect to undo this change." }
  if (receipt.undoneAt || receipt.status === "undone") return { allowed: false, reason: "Already undone." }
  if (receipt.status === "manual") return { allowed: false, reason: "Requires manual restoration in Settings." }
  if (receipt.status === "protected") return { allowed: false, reason: "Protected step — change it directly in Settings." }
  if (receipt.status === "device_pending") return { allowed: false, reason: "Wait for the originating device before undoing." }
  if (receipt.status === "conflict") return { allowed: false, reason: "A newer manual edit was preserved; review before changing." }
  if (receipt.status === "stale") return { allowed: false, reason: "State changed; refresh before undoing." }
  if (receipt.status === "uncertain") return { allowed: false, reason: "Result is uncertain; verify current state first." }
  if (receipt.status === "partial") return { allowed: false, reason: "Partially applied; inspect each step before restoring." }
  if (receipt.status !== "verified") return { allowed: false, reason: "Only verified changes can be undone here." }
  if (!receipt.canUndo || !receipt.changeId) {
    return { allowed: false, reason: receipt.undoReason || "Undo is not available for this change." }
  }
  if (receipt.items.length > 0 && receipt.items.every(i => i.reversibility === "none" || i.reversibility === "manual")) {
    return { allowed: false, reason: "Restore this change manually in Settings." }
  }
  return { allowed: true, reason: "Revert to the verified before value." }
}

const SAFE_GLOBAL_PREFIXES = [
  "settings",
  "servers",
  "schedules",
  "skills",
  "folder",
  "quota",
  "inbox",
  "effects",
  "history",
] as const

/**
 * Resolves a registry `link` into a safe in-app hash href (`#...`) only when authorized
 * and scoped to the allowed workspace. Rejects external URLs, scripts, traversal, and secrets.
 */
export function resolveAdminSettingLink(rawLink: string | undefined, ctx: AdminLinkContext): string | undefined {
  if (!rawLink || !ctx.authorized || ctx.guest) return undefined
  if (typeof rawLink !== "string") return undefined
  let link = rawLink.trim()
  if (!link || /[\x00-\x1f\x7f\\]/.test(link) || looksSecret(link)) return undefined
  if (/^(?:javascript|data|vbscript|http|https|file):/i.test(link) || link.startsWith("//")) return undefined

  if (link.includes("{project}") || link.includes(":project")) {
    if (!ctx.workspaceId) return undefined
    const encoded = encodeURIComponent(ctx.workspaceId)
    link = link.replaceAll("{project}", encoded).replaceAll(":project", encoded)
  }

  if (link.startsWith("#")) link = link.slice(1)
  if (link.startsWith("/")) return undefined
  if (!link || link.includes("..")) return undefined

  const pathOnly = link.split(/[?#]/, 1)[0] ?? ""
  const segs = pathOnly.split("/").filter(Boolean)
  if (!segs.length) return undefined

  const head = segs[0]!
  if (head === "w") {
    const targetWs = segs[1]
    if (!targetWs) return undefined
    let decodedWs: string
    try {
      decodedWs = decodeURIComponent(targetWs)
    } catch {
      return undefined
    }
    if (ctx.workspaceId && decodedWs !== ctx.workspaceId) return undefined
    const sub = segs[2]
    if (sub !== "setup" && sub !== "quest" && sub !== "board" && sub !== "chat") return undefined
    return `#${link}`
  }

  if ((SAFE_GLOBAL_PREFIXES as readonly string[]).includes(head)) {
    return `#${link}`
  }
  return undefined
}

/**
 * Isolates private administration state to the active actor and workspace.
 * On account mismatch or revoked authorization, all private items are cleared.
 */
export function sanitizeAdminSnapshot(
  raw: AdminSnapshot | undefined,
  expectedActorId?: string,
  expectedWorkspaceId?: string,
): AdminSnapshot {
  if (!raw || !raw.authorized) {
    return {
      authorized: false,
      accessLostReason: raw?.accessLostReason || (raw?.authorized === false ? "Access to private administration details was removed." : undefined),
      confirmations: [],
      history: [],
      connected: raw?.connected ?? false,
      updatedAt: raw?.updatedAt,
    }
  }
  if (expectedActorId && raw.actorId && raw.actorId !== expectedActorId) {
    return {
      authorized: false,
      accessLostReason: "Private details were cleared because the account changed.",
      confirmations: [],
      history: [],
      connected: raw.connected ?? false,
      updatedAt: raw.updatedAt,
    }
  }
  const actorId = raw.actorId ?? expectedActorId
  const belongs = (rec: { actorId: string; workspaceId?: string }) =>
    (!actorId || rec.actorId === actorId)
    && (!expectedWorkspaceId || !rec.workspaceId || rec.workspaceId === expectedWorkspaceId)

  return {
    ...raw,
    actorId,
    workspaceId: expectedWorkspaceId ?? raw.workspaceId,
    confirmations: raw.confirmations.filter(belongs),
    history: raw.history.filter(belongs),
  }
}

// ==========================================================================
// Scoped private confirmation note drafts (never mixed with shared chat drafts)
// ==========================================================================

const draftMap = new Map<string, string>()

export function adminDraftKey(actorId: string | undefined, workspaceId: string | undefined, confirmationId: string): string {
  return `${actorId ?? ""}\0${workspaceId ?? ""}\0${confirmationId}`
}

export function getAdminDraft(actorId: string | undefined, workspaceId: string | undefined, confirmationId: string): string {
  return draftMap.get(adminDraftKey(actorId, workspaceId, confirmationId)) ?? ""
}

export function setAdminDraft(actorId: string | undefined, workspaceId: string | undefined, confirmationId: string, text: string): void {
  const key = adminDraftKey(actorId, workspaceId, confirmationId)
  if (!text) draftMap.delete(key)
  else draftMap.set(key, text)
}

export function clearAdminDraft(actorId: string | undefined, workspaceId: string | undefined, confirmationId: string): void {
  draftMap.delete(adminDraftKey(actorId, workspaceId, confirmationId))
}

export function clearAllAdminDrafts(): void {
  draftMap.clear()
}

export function clearOtherActorAdminDrafts(actorId: string | undefined): void {
  const prefix = `${actorId ?? ""}\0`
  for (const key of draftMap.keys()) {
    if (!key.startsWith(prefix)) draftMap.delete(key)
  }
}
