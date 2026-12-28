/** Adapter loaded with the private sheet. One subscription per displayed workspace.
 * No snapshots, drafts, pending callbacks or device replies survive a socket change. */
import type { AdminResult } from "../admin-protocol.ts"
import {
  readAdminPresentation,
  unwrapSavedEffective,
  type AdminConfirmation,
  type AdminItem,
  type AdminPhase,
  type AdminReceipt,
  type AdminSend,
  type AdminSendResult,
  type AdminSnapshot,
  type AdminSubscribe,
} from "./game/admin-model.ts"
import { sendAdminFrame, watchAdminFrames, type AdminCommand } from "./admin-socket.ts"

const views = new Set<{ project: string; read(): AdminSnapshot }>()
const waiting = new Map<string, { project: string; confirmId?: string; finish(result: AdminSendResult): void }>()
const lost = { ok: false, why: "Check your private history before retrying." } as const

function mapItemStatus(status: AdminResult["items"][number]["status"]): AdminItem["status"] {
  if (status === "preview") return "pending_confirmation"
  if (status === "blocked") return "failed"
  if (status === "pending") return "device_pending"
  if (status === "skipped") return "cancelled"
  return status
}

function present(r: AdminResult & { presentation?: unknown }, actorId: string, workspaceId: string) {
  const presentation = readAdminPresentation(r.presentation?.kind === "clarification"
    ? { ...r.presentation, phase: "clarification", readOnly: true } : r.presentation)
  const items: AdminItem[] = r.items.map(i => {
    const labelMeta = presentation?.itemLabels?.[i.id]
    const beforeUnwrapped = unwrapSavedEffective(i.before)
    const afterUnwrapped = unwrapSavedEffective(i.after)
    const proposedUnwrapped = unwrapSavedEffective(i.proposed)
    return {
      id: i.id,
      title: labelMeta?.title ?? i.title,
      target: i.target,
      targetLabel: labelMeta?.targetLabel,
      scope: i.scope,
      link: i.link,
      before: {
        current: beforeUnwrapped.wrapped ? beforeUnwrapped.saved : i.before,
        ...(beforeUnwrapped.effective !== undefined ? { effective: beforeUnwrapped.effective } : {}),
      },
      proposed: {
        current: proposedUnwrapped.wrapped ? proposedUnwrapped.saved : i.proposed,
        proposed: proposedUnwrapped.wrapped ? proposedUnwrapped.saved : i.proposed,
      },
      ...(i.after !== undefined
        ? {
          after: {
            current: afterUnwrapped.wrapped ? afterUnwrapped.saved : i.after,
            ...(afterUnwrapped.effective !== undefined ? { effective: afterUnwrapped.effective } : {}),
          },
        }
        : {}),
      consequences: i.consequences,
      evidence: i.evidence,
      reason: i.reason,
      status: mapItemStatus(i.status),
      reversibility: i.undo ? "undo" : "manual",
      ...(labelMeta?.choices ? { choices: labelMeta.choices } : {}),
      ...(labelMeta?.before ? { beforeLabel: labelMeta.before } : {}),
      ...(labelMeta?.beforeEffective ? { beforeEffectiveLabel: labelMeta.beforeEffective } : {}),
      ...(labelMeta?.proposed ? { proposedLabel: labelMeta.proposed } : {}),
      ...(labelMeta?.after ? { afterLabel: labelMeta.after } : {}),
      ...(labelMeta?.afterEffective ? { afterEffectiveLabel: labelMeta.afterEffective } : {}),
    }
  })
  const firstItem = items[0]
  const title = presentation?.title
    ?? (items.length === 1 ? (firstItem?.title || "Settings") : items.map(i => i.title).filter(Boolean).join(", ") || "Settings")
  return {
    actorId,
    workspaceId,
    workspaceName: presentation?.workspaceName,
    presentation,
    items,
    title,
    scope: firstItem?.scope ?? "workspace" as const,
    link: firstItem?.link,
  }
}

function phaseForResult(r: AdminResult, readOnly: boolean, presentedPhase?: AdminPhase): AdminPhase | undefined {
  if (presentedPhase) return presentedPhase
  if (readOnly && r.status === "preview") return "comparison"
  switch (r.status) {
    case "confirmation": return "confirmation"
    case "preview": return "preview"
    case "blocked": return "blocked"
    case "pending": return "pending"
    case "uncertain": return "uncertain"
    case "verified": return "verified"
    case "conflict":
    case "partial": return "recovery"
    default: return undefined
  }
}

function receipt(r: AdminResult & { at?: number; presentation?: unknown }, actor: string, project: string): AdminReceipt {
  const base = present(r, actor, project)
  const phase = phaseForResult(r, base.presentation?.readOnly === true, base.presentation?.phase)
  return {
    ...base,
    id: r.operationId ?? r.requestId,
    changeId: r.operationId,
    at: r.at ?? Date.now(),
    reason: r.reason,
    phase,
    verified: r.status === "verified",
    canUndo: r.status === "verified" && r.undo,
    status: r.status === "blocked" ? "failed" : r.status === "pending" ? "device_pending"
      : r.status === "confirmation" || r.status === "preview" ? "pending_confirmation" : r.status,
  }
}

function confirmation(r: AdminResult & { presentation?: unknown }, actor: string, project: string): AdminConfirmation[] {
  if (!r.previewId || !r.expiresAt || !["preview", "confirmation"].includes(r.status)) return []
  const base = present(r, actor, project)
  const readOnly = base.presentation?.readOnly === true || base.presentation?.phase === "comparison"
  const phase = phaseForResult(r, readOnly, base.presentation?.phase)
  return [{
    ...base,
    id: r.previewId,
    previewId: r.previewId,
    revision: r.previewId,
    createdAt: Date.now(),
    expiresAt: r.expiresAt,
    requiresConfirmation: !readOnly,
    readOnly,
    phase,
    summary: base.presentation?.summary ?? r.reason,
    consequences: base.presentation?.consequence
      ? [base.presentation.consequence]
      : r.items.flatMap(i => i.consequences),
    risk: readOnly ? "read" : r.status === "confirmation" ? "consequential" : "low",
  }]
}

export function presentAdminReceipt(
  r: AdminResult & { at?: number; presentation?: unknown },
  actor: string,
  project: string,
): AdminReceipt {
  return receipt(r, actor, project)
}

export function presentAdminConfirmation(
  r: AdminResult & { presentation?: unknown },
  actor: string,
  project: string,
): AdminConfirmation[] {
  return confirmation(r, actor, project)
}

export const subscribeAdmin: AdminSubscribe = (listener, scope) => {
  const project = scope?.workspaceId, actor = scope?.actorId
  const empty: AdminSnapshot = { authorized: false, confirmations: [], history: [], connected: false }
  if (!project || !actor) { listener(empty); return () => {} }
  let state = empty
  const view = { project, read: () => state }
  views.add(view)
  function refresh() {
    sendAdminFrame({ kind: "history", project: view.project, requestId: crypto.randomUUID() })
  }
  const off = watchAdminFrames(event => {
    if (event.kind === "clear") {
      state = empty
      for (const pending of waiting.values()) pending.finish(lost)
      listener(state)
      refresh()
      return
    }
    if (event.kind === "progress" || event.kind === "policy" || event.project !== project || event.actorId !== actor) return
    const pending = waiting.get(event.requestId)
    const finish = pending?.project === project ? pending.finish : undefined
    if (event.kind === "history") {
      state = { authorized: true, connected: true, actorId: actor, workspaceId: project,
        confirmations: event.pending.flatMap(r => confirmation(r, actor, project)),
        history: event.history.map(r => receipt(r, actor, project)) }
      finish?.({ ok: true })
    } else if (event.kind === "result") {
      const r = event.result
      const next = confirmation(r, actor, project)
      // The server consumes the preview even when a stale Confirm is blocked.
      // That refusal has no journal entry for a history refresh to recover.
      const confirmed = finish && !next.length ? pending?.confirmId : undefined
      const refused = !!confirmed && r.status === "blocked"
      const item = receipt(refused ? { ...r, requestId: event.requestId } : r, actor, project)
      state = { ...state, authorized: true, connected: true, actorId: actor, workspaceId: project,
        confirmations: [...next, ...state.confirmations.filter(c => c.id !== r.previewId && c.id !== confirmed)],
        history: next.length ? state.history : [item, ...state.history.filter(h => h.id !== item.id)] }
      // Undo can return a review first. Keep it in place until the owner
      // decides, without racing Confirm against a redundant history request.
      finish?.(next.length ? { ok: true, status: "pending_confirmation", message: "Review the change before confirming." }
        : r.status === "verified" || r.status === "cancelled" ? { ok: true }
        : { ok: false, why: r.reason || lost.why })
      if (finish && !next.length && !refused) refresh()
    } else finish?.(lost)
    listener(state)
  })
  refresh()
  return () => {
    off()
    views.delete(view)
    for (const pending of waiting.values()) if (pending.project === project) pending.finish(lost)
  }
}

export const sendAdmin: AdminSend = async action => {
  const eligible = [...views].filter(v => {
    const state = v.read()
    if (action.kind === "refresh") return true
    if (action.kind === "undo") return state.history.some(h => h.id === action.id && h.changeId === action.changeId && h.canUndo)
    return state.confirmations.some(c => c.id === action.id && (action.kind === "cancel" ||
      action.kind === "confirm" && c.previewId === action.previewId && c.revision === action.revision))
  })
  if (eligible.length !== 1 || action.kind === "ack_device") return lost
  const requestId = crypto.randomUUID(), project = eligible[0]!.project
  const command: AdminCommand = action.kind === "refresh" ? { kind: "history", requestId, project }
    : action.kind === "undo" ? { kind: "undo", operationId: action.changeId, requestId, project }
    : { kind: action.kind, previewId: action.id, requestId, project }
  return new Promise<AdminSendResult>(resolve => {
    const timeout = setTimeout(() => finish(lost), 30_000)
    function finish(result: AdminSendResult) {
      clearTimeout(timeout)
      waiting.delete(requestId)
      resolve(result)
    }
    waiting.set(requestId, { project, finish, confirmId: command.kind === "confirm" ? command.previewId : undefined })
    if (!sendAdminFrame(command)) finish(lost)
  })
}
