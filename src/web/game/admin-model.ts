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

export type AdminPhase =
  | "submitted"
  | "processing"
  | "clarification"
  | "comparison"
  | "preview"
  | "confirmation"
  | "blocked"
  | "pending"
  | "uncertain"
  | "verified"
  | "recovery"

export type AdminChoiceLabel = {
  value: unknown
  label: string
}

export type AdminItemPresentation = {
  title?: string
  before?: string
  beforeEffective?: string
  proposed?: string
  after?: string
  afterEffective?: string
  targetLabel?: string
  choices?: readonly AdminChoiceLabel[]
}

export type AdminPresentation = {
  phase?: AdminPhase
  workspaceName?: string
  title?: string
  summary?: string
  consequence?: string
  nextStep?: string
  readOnly?: boolean
  itemLabels?: Readonly<Record<string, AdminItemPresentation>>
}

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
  targetLabel?: string
  scope: AdminScope
  link?: string
  before: AdminValueSummary
  proposed: AdminValueSummary
  after?: AdminValueSummary
  consequences: readonly string[]
  conflicts?: readonly string[]
  evidence?: readonly string[]
  reason?: string
  status?: AdminStatus
  reversibility?: AdminReversibility
  choices?: readonly AdminChoiceLabel[]
  beforeLabel?: string
  beforeEffectiveLabel?: string
  proposedLabel?: string
  afterLabel?: string
  afterEffectiveLabel?: string
}

export type AdminConfirmation = {
  id: string
  previewId: string
  revision: string
  actorId: string
  workspaceId?: string
  workspaceName?: string
  scope: AdminScope
  risk: AdminRisk
  title: string
  summary?: string
  items: readonly AdminItem[]
  consequences: readonly string[]
  expiresAt: number
  createdAt: number
  requiresConfirmation: boolean
  readOnly?: boolean
  phase?: AdminPhase
  presentation?: AdminPresentation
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
  workspaceName?: string
  scope: AdminScope
  title: string
  status: AdminStatus
  phase?: AdminPhase
  presentation?: AdminPresentation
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
  workspaceName?: string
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

export function adminScopeLabel(scope: AdminScope, workspaceName?: string): string {
  if (scope === "workspace" && workspaceName && !looksSecret(workspaceName)) {
    return workspaceName.trim() || SCOPE_LABELS.workspace
  }
  return SCOPE_LABELS[scope] ?? "Scoped"
}

const TRUSTED_CHOICE_LABELS: Readonly<Record<string, readonly AdminChoiceLabel[]>> = {
  "setting.god.models.fallback": [
    { value: null, label: "Only with a rule" },
    { value: undefined, label: "Only with a rule" },
    { value: "rule", label: "Only with a rule" },
    { value: "only-with-rule", label: "Only with a rule" },
    { value: "ask", label: "Ask me" },
    { value: "auto", label: "Go on with another" },
  ],
  "setting.god.models.push": [
    { value: "ask", label: "Ask me first" },
    { value: "alone", label: "Go live automatically" },
  ],
  "order.project.push": [
    { value: "ask", label: "Ask me first" },
    { value: "alone", label: "Go live automatically" },
  ],
  "setting.ichor.you.enter": [
    { value: "send", label: "Enter sends" },
    { value: "line", label: "Enter adds a new line" },
  ],
}

const ADMIN_PHASES = new Set<AdminPhase>([
  "submitted",
  "processing",
  "clarification",
  "comparison",
  "preview",
  "confirmation",
  "blocked",
  "pending",
  "uncertain",
  "verified",
  "recovery",
])

function safeText(value: unknown, maxLen = 280): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed || looksSecret(trimmed)) return undefined
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed
}

/**
 * Safely reads optional task-4 `AdminResult.presentation` metadata without coupling
 * to a rigid server schema or leaking secrets.
 */
export function readAdminPresentation(raw: unknown): AdminPresentation | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const phase = typeof obj.phase === "string" && ADMIN_PHASES.has(obj.phase as AdminPhase)
    ? (obj.phase as AdminPhase)
    : undefined
  const out: AdminPresentation = {
    ...(phase ? { phase } : {}),
    ...(safeText(obj.workspaceName, 120) ? { workspaceName: safeText(obj.workspaceName, 120) } : {}),
    ...(safeText(obj.title, 160) ? { title: safeText(obj.title, 160) } : {}),
    ...(safeText(obj.summary, 320) ? { summary: safeText(obj.summary, 320) } : {}),
    ...(safeText(obj.consequence, 240) ? { consequence: safeText(obj.consequence, 240) } : {}),
    ...(safeText(obj.nextStep, 240) ? { nextStep: safeText(obj.nextStep, 240) } : {}),
    ...(typeof obj.readOnly === "boolean" ? { readOnly: obj.readOnly } : {}),
  }
  if (obj.itemLabels && typeof obj.itemLabels === "object" && !Array.isArray(obj.itemLabels)) {
    const itemLabels: Record<string, AdminItemPresentation> = {}
    for (const [id, entry] of Object.entries(obj.itemLabels as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
      const e = entry as Record<string, unknown>
      const choices = Array.isArray(e.choices)
        ? e.choices
          .filter((c): c is { value: unknown; label: string } =>
            !!c && typeof c === "object" && !Array.isArray(c) && typeof (c as Record<string, unknown>).label === "string")
          .map(c => ({ value: c.value, label: safeText(c.label, 80) ?? "" }))
          .filter(c => !!c.label)
        : undefined
      itemLabels[id] = {
        ...(safeText(e.title, 120) ? { title: safeText(e.title, 120) } : {}),
        ...(safeText(e.before, 120) ? { before: safeText(e.before, 120) } : {}),
        ...(safeText(e.beforeEffective, 120) ? { beforeEffective: safeText(e.beforeEffective, 120) } : {}),
        ...(safeText(e.proposed, 120) ? { proposed: safeText(e.proposed, 120) } : {}),
        ...(safeText(e.after, 120) ? { after: safeText(e.after, 120) } : {}),
        ...(safeText(e.afterEffective, 120) ? { afterEffective: safeText(e.afterEffective, 120) } : {}),
        ...(safeText(e.targetLabel, 120) ? { targetLabel: safeText(e.targetLabel, 120) } : {}),
        ...(choices && choices.length > 0 ? { choices } : {}),
      }
    }
    if (Object.keys(itemLabels).length > 0) out.itemLabels = itemLabels
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** True when a value is a plain object holding saved/effective state like `{ saved: "auto", effective: "auto" }`. */
export function unwrapSavedEffective(value: unknown): { saved?: unknown; effective?: unknown; wrapped: boolean } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { saved: value, wrapped: false }
  }
  const obj = value as Record<string, unknown>
  const hasSaved = "saved" in obj || "current" in obj
  const hasEffective = "effective" in obj
  const keys = Object.keys(obj)
  if ((hasSaved || hasEffective) && keys.every(k => k === "saved" || k === "current" || k === "effective" || k === "label")) {
    return {
      saved: "saved" in obj ? obj.saved : obj.current,
      effective: hasEffective ? obj.effective : undefined,
      wrapped: true,
    }
  }
  return { saved: value, wrapped: false }
}

/** Resolves a value using trusted Settings choice labels, falling back to safe formatting. */
export function formatAdminChoiceLabel(
  itemId: string | undefined,
  value: unknown,
  choices?: readonly AdminChoiceLabel[],
): string {
  const unwrapped = unwrapSavedEffective(value)
  const targetVal = unwrapped.wrapped ? unwrapped.saved : value
  const lookup = (list: readonly AdminChoiceLabel[] | undefined) => {
    if (!list) return undefined
    for (const choice of list) {
      if (Object.is(choice.value, targetVal)) return choice.label
    }
    return undefined
  }
  const custom = lookup(choices)
  if (custom) return custom
  if (itemId) {
    const trusted = lookup(TRUSTED_CHOICE_LABELS[itemId])
    if (trusted) return trusted
  }
  if (unwrapped.wrapped && targetVal !== undefined) {
    return formatAdminValue(targetVal)
  }
  return formatAdminValue(value)
}

export function isInternalTargetId(target: string | undefined): boolean {
  if (!target) return false
  const t = target.trim()
  if (!t) return false
  if (/^(setting|order|control|move|ws|proj|project|quest|conf|prev|rcpt|op|chg|rev|dev)[.:_-]/i.test(t)) return true
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return true
  if (/^[0-9a-f]{16,}$/i.test(t)) return true
  if (/^[^\s]+:[^\s]+$/.test(t) && !t.includes(" ")) return true
  return false
}

/** Human-readable target label; suppresses internal IDs and secrets. */
export function formatAdminTarget(item: Pick<AdminItem, "target" | "targetLabel" | "scope">, workspaceName?: string): string | undefined {
  const explicit = safeText(item.targetLabel, 120)
  if (explicit) return explicit
  if (item.scope === "workspace" && workspaceName && !looksSecret(workspaceName)) {
    return workspaceName.trim() || undefined
  }
  const raw = safeText(item.target, 120)
  if (!raw || isInternalTargetId(raw)) return undefined
  return raw
}

export type FormattedAdminItemValues = {
  beforeSaved: string
  beforeEffective?: string
  beforeRaw?: string
  beforeEffectiveRaw?: string
  proposed: string
  proposedRaw?: string
  afterSaved?: string
  afterEffective?: string
  afterRaw?: string
  transition: string
  hasDistinctEffective: boolean
}

function maybeRaw(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || typeof value === "boolean") return undefined
  const unwrapped = unwrapSavedEffective(value)
  const core = unwrapped.wrapped ? unwrapped.saved : value
  const raw = formatAdminValue(core, 120)
  if (raw === label || raw === "Hidden for safety" || raw === "Not set") return undefined
  return raw
}

export function formatAdminItemValues(item: AdminItem, showAfter: boolean): FormattedAdminItemValues {
  // An addition has no previous spelling. History keeps the verified outcome
  // without retaining the owner's free text, so a missing value is intentional.
  if (item.id === "setting.ichor.voice.words" && item.before.current === null) {
    const word = safeText(item.proposed.proposed ?? item.proposed.current, 80)
    const added = showAfter && item.status === "verified"
    const after = added ? safeText(item.after?.current, 80) : undefined
    return {
      beforeSaved: "Not in dictionary", proposed: word ?? "One new spelling",
      ...(added && { afterSaved: after ?? "Word added" }),
      transition: added ? after ? `Added “${after}”` : "Word added"
        : showAfter ? "Check your Voice dictionary" : word ? `Add “${word}”` : "Review spelling",
      hasDistinctEffective: false,
    }
  }
  const beforeUnwrapped = unwrapSavedEffective(item.before.current)
  const beforeSavedVal = beforeUnwrapped.wrapped ? beforeUnwrapped.saved : item.before.current
  const beforeEffVal = item.before.effective !== undefined
    ? item.before.effective
    : beforeUnwrapped.effective

  const beforeSaved = safeText(item.beforeLabel, 120)
    ?? formatAdminChoiceLabel(item.id, beforeSavedVal, item.choices)
  const beforeEffective = beforeEffVal !== undefined
    ? (safeText(item.beforeEffectiveLabel, 120)
      ?? formatAdminChoiceLabel(item.id, beforeEffVal, item.choices))
    : undefined
  const effectiveDiffersBefore = beforeEffective !== undefined && beforeEffective !== beforeSaved

  const proposedRawVal = item.proposed.proposed ?? item.proposed.current
  const proposedUnwrapped = unwrapSavedEffective(proposedRawVal)
  const proposedVal = proposedUnwrapped.wrapped ? proposedUnwrapped.saved : proposedRawVal
  const proposed = safeText(item.proposedLabel, 120)
    ?? formatAdminChoiceLabel(item.id, proposedVal, item.choices)

  let afterSaved: string | undefined
  let afterEffective: string | undefined
  let afterRaw: string | undefined
  let effectiveDiffersAfter = false
  if (showAfter && item.after) {
    const afterUnwrapped = unwrapSavedEffective(item.after.current)
    const afterSavedVal = afterUnwrapped.wrapped ? afterUnwrapped.saved : item.after.current
    const afterEffVal = item.after.effective !== undefined
      ? item.after.effective
      : afterUnwrapped.effective
    afterSaved = safeText(item.afterLabel, 120)
      ?? formatAdminChoiceLabel(item.id, afterSavedVal, item.choices)
    afterEffective = afterEffVal !== undefined
      ? (safeText(item.afterEffectiveLabel, 120)
        ?? formatAdminChoiceLabel(item.id, afterEffVal, item.choices))
      : undefined
    effectiveDiffersAfter = afterEffective !== undefined && afterEffective !== afterSaved
    afterRaw = maybeRaw(afterSavedVal, afterSaved)
  }

  const endLabel = afterSaved ?? proposed
  const transition = beforeSaved === "Not set"
    ? endLabel
    : `${beforeSaved} → ${endLabel}`

  return {
    beforeSaved,
    ...(effectiveDiffersBefore ? { beforeEffective } : {}),
    beforeRaw: maybeRaw(beforeSavedVal, beforeSaved),
    beforeEffectiveRaw: effectiveDiffersBefore ? maybeRaw(beforeEffVal, beforeEffective!) : undefined,
    proposed,
    proposedRaw: maybeRaw(proposedVal, proposed),
    ...(afterSaved !== undefined ? { afterSaved } : {}),
    ...(effectiveDiffersAfter ? { afterEffective } : {}),
    afterRaw,
    transition,
    hasDistinctEffective: effectiveDiffersBefore || effectiveDiffersAfter,
  }
}

export function canConfirmAdmin(
  conf: AdminConfirmation,
  ctx: { authorized: boolean; connected?: boolean; now?: number },
): { allowed: boolean; reason?: string } {
  if (!ctx.authorized) return { allowed: false, reason: "You are not authorized to confirm this change." }
  if (ctx.connected === false) return { allowed: false, reason: "Reconnect to confirm this change." }
  if (conf.risk === "protected") return { allowed: false, reason: "Open the protected setting directly to make this change." }
  if (conf.risk === "read" || conf.readOnly) return { allowed: false, reason: "Read-only preview — nothing can be confirmed here." }
  if (!conf.requiresConfirmation) return { allowed: false, reason: "No confirmation is available for this item." }
  if (conf.phase === "comparison" || conf.phase === "clarification" || conf.phase === "processing" || conf.phase === "submitted" || conf.phase === "blocked") {
    return { allowed: false, reason: "Nothing is ready to confirm yet." }
  }
  if (isConfirmationExpired(conf, ctx.now)) return { allowed: false, reason: "This preview expired. Refresh to review current values." }
  return { allowed: true }
}

export function explainAdminPhase(phase: AdminPhase): AdminStatusGuide {
  switch (phase) {
    case "submitted":
      return {
        label: "Sent",
        tone: "calm",
        explanation: "Your request was sent privately.",
        nextAction: "Wait for Ichor to check the current state.",
      }
    case "processing":
      return {
        label: "Working on it",
        tone: "run",
        explanation: "Checking the current values and rules.",
        nextAction: "Nothing to tap yet.",
      }
    case "clarification":
      return {
        label: "Needs a choice",
        tone: "you",
        explanation: "Tell God which setting or workspace you meant before anything changes.",
        nextAction: "Reply with the option you want.",
      }
    case "comparison":
      return {
        label: "Read-only preview",
        tone: "calm",
        explanation: "Showing what would change without applying anything.",
        nextAction: "Ask God to make the change when you are ready.",
      }
    case "preview":
      return {
        label: "Preview",
        tone: "calm",
        explanation: "Review the proposed values before anything changes.",
        nextAction: "Confirm to apply or Cancel to leave it alone.",
      }
    case "confirmation":
      return explainAdminStatus("pending_confirmation")
    case "blocked":
      return {
        label: "Not allowed",
        tone: "bad",
        explanation: "This change is blocked by permissions or protection rules.",
        nextAction: "Open the setting directly if you have access.",
      }
    case "pending":
      return explainAdminStatus("device_pending")
    case "uncertain":
      return explainAdminStatus("uncertain")
    case "verified":
      return explainAdminStatus("verified")
    case "recovery":
      return {
        label: "Needs review",
        tone: "bad",
        explanation: "Check the current value before trying again.",
        nextAction: "Refresh or open the setting directly.",
      }
  }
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

/** Checks whether `rawLink` points to the same target after resolution. */
export function resolveSingleAdminLink(
  primary: string | undefined,
  items: readonly AdminItem[],
  ctx: AdminLinkContext,
): { cardLink?: string; itemLinks: Map<string, string> } {
  const itemLinks = new Map<string, string>()
  for (const item of items) {
    const href = resolveAdminSettingLink(item.link, ctx)
    if (href) itemLinks.set(`${item.id}:${item.target ?? ""}`, href)
  }
  const resolvedPrimary = resolveAdminSettingLink(primary, ctx)
  const uniqueItemLinks = new Set(itemLinks.values())
  if (items.length === 1) {
    const onlyHref = uniqueItemLinks.size === 1 ? [...uniqueItemLinks][0] : resolvedPrimary
    return { cardLink: onlyHref, itemLinks: new Map() }
  }
  if (resolvedPrimary && uniqueItemLinks.has(resolvedPrimary)) {
    return { cardLink: undefined, itemLinks }
  }
  return { cardLink: resolvedPrimary, itemLinks }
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
