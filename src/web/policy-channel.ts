/**
 * Private live frame adapter for standing policies (`kind: "policy"`).
 * Reuses src/web/admin-socket.ts without caching policy data in localStorage,
 * document stores, order queues, or reconnect replay.
 * Matches actorId, project, and requestId strictly and clears all private state
 * on clear, disconnect, identity change, or workspace change.
 */
import { sendAdminFrame, watchAdminFrames, type AdminCommand, type AdminEvent } from "./admin-socket.ts"
import {
  EMPTY_POLICY_SNAPSHOT,
  type PolicyCommand,
  type PolicyReply,
  type PolicySend,
  type PolicySendResult,
  type PolicySnapshot,
  type PolicySubscribe,
} from "./game/policy-model.ts"

type WaitingEntry = {
  actorId: string
  project: string
  finish: (result: PolicySendResult) => void
}

const waiting = new Map<string, WaitingEntry>()
let activeScope: { actorId?: string; project?: string } = {}
const disconnectedResult: PolicySendResult = {
  ok: false,
  offline: true,
  why: "Not connected. Check standing policies before retrying.",
}

function sendPolicyFrame(command: PolicyCommand): boolean {
  // Task 3 carries private policy frames as `{ kind: "policy", ... }` over the admin socket.
  const frame = { kind: "policy", ...command } as unknown as AdminCommand
  return sendAdminFrame(frame)
}

function isPolicyReply(event: AdminEvent): event is AdminEvent & PolicyReply {
  const rec = event as unknown as Record<string, unknown>
  return rec.kind === "policy" && typeof rec.project === "string" && typeof rec.requestId === "string"
}

function clearPending(why = disconnectedResult.why) {
  for (const [id, entry] of waiting) {
    waiting.delete(id)
    entry.finish({ ok: false, offline: true, why })
  }
}

export const subscribePolicies: PolicySubscribe = (listener, scope) => {
  const project = scope?.project
  const actorId = scope?.actorId
  if (!project || !actorId) {
    activeScope = {}
    clearPending("Owner identity or workspace is missing.")
    listener(EMPTY_POLICY_SNAPSHOT)
    return () => {}
  }

  // Clear any prior actor/workspace state before subscribing to a new scope.
  if (activeScope.actorId !== actorId || activeScope.project !== project) {
    clearPending("Private policies were cleared because the account or workspace changed.")
    activeScope = { actorId, project }
  }

  let state: PolicySnapshot = {
    ...EMPTY_POLICY_SNAPSHOT,
    actorId,
    project,
  }

  const refresh = () => {
    const requestId = crypto.randomUUID()
    if (!sendPolicyFrame({ kind: "list", project, requestId })) {
      state = { ...state, connected: false, error: disconnectedResult.why }
      listener(state)
    }
  }

  const off = watchAdminFrames(event => {
    if (event.kind === "clear") {
      clearPending()
      state = { ...EMPTY_POLICY_SNAPSHOT, actorId, project, connected: false }
      listener(state)
      refresh()
      return
    }
    if (!isPolicyReply(event)) return
    if (event.project !== project || event.actorId !== actorId) return

    const pending = waiting.get(event.requestId)
    const finish =
      pending && pending.project === project && pending.actorId === actorId
        ? pending.finish
        : undefined
    if (finish) waiting.delete(event.requestId)

    const policies = event.policies
      ? event.policies.filter(p => p.actorId === actorId && p.workspaceId === project)
      : event.policy && event.policy.actorId === actorId && event.policy.workspaceId === project
        ? [event.policy, ...state.policies.filter(p => p.id !== event.policy!.id)]
        : state.policies

    const history = event.history
      ? event.history.filter(h => h.actorId === actorId && h.workspaceId === project)
      : state.history

    const routes = event.routes ?? state.routes

    state = {
      authorized: true,
      connected: true,
      actorId,
      project,
      stale: Boolean(event.stale),
      policies: event.review
        ? policies.map(p => (p.id === event.review!.policyId ? { ...p, review: event.review } : p))
        : policies,
      history,
      routes,
      updatedAt: event.updatedAt ?? Date.now(),
      error: event.ok ? undefined : event.reason,
    }
    listener(state)

    if (finish) {
      finish({
        ok: event.ok,
        why: event.reason,
        conflict: event.conflict,
        stale: event.stale,
        review: event.review,
        policy: event.policy,
      })
    }
  })

  refresh()

  return () => {
    off()
    for (const [id, entry] of waiting) {
      if (entry.project === project && entry.actorId === actorId) {
        waiting.delete(id)
        entry.finish({ ok: false, offline: true, why: "Closed before server replied." })
      }
    }
  }
}

export const sendPolicyCommand: PolicySend = async command => {
  const actorId = activeScope.actorId
  const project = activeScope.project
  if (!actorId || !project || command.project !== project) {
    return { ok: false, why: "Workspace or owner identity changed. Nothing was sent." }
  }
  const requestId = command.requestId || crypto.randomUUID()
  const payload: PolicyCommand = { ...command, project, requestId }
  return new Promise<PolicySendResult>(resolve => {
    const timer = setTimeout(() => {
      if (!waiting.has(requestId)) return
      waiting.delete(requestId)
      resolve({ ok: false, offline: true, why: "No reply yet. Refresh standing policies before retrying." })
    }, 30_000)

    waiting.set(requestId, {
      actorId,
      project,
      finish: result => {
        clearTimeout(timer)
        resolve(result)
      },
    })

    if (!sendPolicyFrame(payload)) {
      clearTimeout(timer)
      waiting.delete(requestId)
      resolve(disconnectedResult)
    }
  })
}
