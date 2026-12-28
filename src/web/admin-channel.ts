/** Adapter loaded with the private sheet. One subscription per displayed workspace.
 * No snapshots, drafts, pending callbacks or device replies survive a socket change. */
import type { AdminResult } from "../admin-protocol.ts"
import type { AdminConfirmation, AdminReceipt, AdminSend, AdminSendResult, AdminSnapshot, AdminSubscribe } from "./game/admin-model.ts"
import { sendAdminFrame, watchAdminFrames, type AdminCommand } from "./admin-socket.ts"

const views = new Set<{ project: string; read(): AdminSnapshot }>()
const waiting = new Map<string, { project: string; finish(result: AdminSendResult): void }>()
const lost = { ok: false, why: "Check your private history before retrying." } as const

function present(r: AdminResult, actorId: string, workspaceId: string) {
  const items = r.items.map(i => ({
    id: i.id, title: i.title, target: i.target, scope: i.scope, link: i.link,
    before: { current: i.before }, proposed: { current: i.proposed, proposed: i.proposed },
    after: { current: i.after }, consequences: i.consequences,
  }))
  return { actorId, workspaceId, items, title: items.map(i => i.title).join(", ") || "Settings",
    scope: items[0]?.scope ?? "workspace" as const, link: items[0]?.link }
}
function receipt(r: AdminResult & { at?: number }, actor: string, project: string): AdminReceipt {
  return { ...present(r, actor, project), id: r.operationId ?? r.requestId, changeId: r.operationId,
    at: r.at ?? Date.now(), reason: r.reason, verified: r.status === "verified", canUndo: r.undo,
    status: r.status === "blocked" ? "failed" : r.status === "pending" ? "device_pending"
      : r.status === "confirmation" || r.status === "preview" ? "pending_confirmation" : r.status }
}
function confirmation(r: AdminResult, actor: string, project: string): AdminConfirmation[] {
  if (!r.previewId || !r.expiresAt || !["preview", "confirmation"].includes(r.status)) return []
  return [{ ...present(r, actor, project), id: r.previewId, previewId: r.previewId, revision: r.previewId,
    createdAt: Date.now(), expiresAt: r.expiresAt, requiresConfirmation: true, summary: r.reason,
    consequences: r.items.flatMap(i => i.consequences), risk: r.status === "confirmation" ? "consequential" : "low" }]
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
    if (event.kind === "policy" || event.project !== project || event.actorId !== actor) return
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
      const item = receipt(r, actor, project)
      state = { ...state, authorized: true, connected: true, actorId: actor, workspaceId: project,
        confirmations: [...next, ...state.confirmations.filter(c => c.id !== r.previewId)],
        history: next.length ? state.history : [item, ...state.history.filter(h => h.id !== item.id)] }
      finish?.(r.status === "verified" || r.status === "cancelled" ? { ok: true }
        : { ok: false, why: r.reason || lost.why })
      if (finish) refresh()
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
    waiting.set(requestId, { project, finish })
    if (!sendAdminFrame(command)) finish(lost)
  })
}
