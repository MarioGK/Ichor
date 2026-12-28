import { watchAdminFrames } from "./admin-socket.ts"
import { watchOutbox } from "./outbox.ts"

export type AdminProgress = {
  actorId: string
  workspaceId: string
  requestId: string
  stage: "submitted" | "processing" | "clarification" | "completed"
  message?: string
}

/** Only the page holding the original socket receives these events. No cache,
 * and no dependence on history or a model-supplied operation identifier. */
export function subscribeAdminProgress(listener: (event?: AdminProgress) => void,
  scope: { actorId?: string; workspaceId?: string; requestId?: string }) {
  const { actorId, workspaceId, requestId } = scope
  if (!actorId || !workspaceId) return () => {}
  let queued = new Set<string>()
  const off = watchAdminFrames(frame => {
    if (frame.kind === "clear") { queued.clear(); listener(); return }
    if (frame.kind !== "progress" || frame.actorId !== actorId || frame.project !== workspaceId ||
        requestId && frame.requestId !== requestId) return
    listener({ actorId, workspaceId, requestId: frame.requestId, stage: frame.stage, message: frame.message })
  })
  const stop = watchOutbox(items => {
    const next = new Set<string>()
    for (const item of items) {
      if (item.wrong || item.person !== actorId || item.target.project !== workspaceId ||
          item.target.questChat || requestId && item.id !== requestId) continue
      next.add(item.id)
      if (!queued.has(item.id)) listener({ actorId, workspaceId, requestId: item.id, stage: "submitted" })
    }
    queued = next
  })
  return () => { stop(); off() }
}
