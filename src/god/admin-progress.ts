import { adminSubmission, type AdminBinding } from "../admin/binding.ts"
import type { AdminResult } from "../admin-protocol.ts"
import { automationPaused } from "../store.ts"
import { looksSecret } from "../secret.ts"

type Stage = "processing" | "clarification" | "completed"
type Frame = { kind: "progress"; requestId: string; stage: Stage; message?: string }
type Sender = (project: string, frame: Frame) => boolean
const pages = new WeakMap<object, Sender>()

export function watchAdminPage(page: object, send: Sender) {
  pages.set(page, send)
  return () => { pages.delete(page) }
}

const sent = new WeakMap<AdminBinding, Stage>()

/** A turn can end in a private question. Completion means the answer arrived,
 * never that a proposed change was verified. No replay on a different socket. */
export function adminProgress(binding: AdminBinding, stage: Stage, message?: string) {
  try {
    const last = sent.get(binding)
    if (automationPaused || last && (last !== "processing" || stage === last)) return
    const submission = adminSubmission(binding)
    if (!submission) return
    const { socket, project, ids } = submission
    const send = pages.get(socket)
    if (!send) return
    const detail = message && message.length <= 240 && !looksSecret(message) && !/bearer|credential|password|token|secret/i.test(message)
      ? message : undefined
    for (const requestId of ids) {
      if (!send(project, { kind: "progress", requestId, stage, message: detail })) return
    }
    sent.set(binding, stage)
  } catch { /* A stale binding or disconnected page gets no follow-up. */ }
}

/** A failed delivery must not announce a completed reply. */
export function adminDelivered(binding: AdminBinding, result: AdminResult) {
  if (sent.get(binding) !== "processing") return
  adminProgress(binding, result.presentation?.kind === "clarification" ? "clarification" : "completed")
}
