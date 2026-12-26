/** Orders of the page: retry a failed open owner note in place without copying it. */
import * as ask from "../asked.ts"
import { isOwnerNote } from "../decide.ts"
import type { Orders } from "../orders.ts"
import { get, save } from "../store.ts"

export const orders = {
  "note.retry"(x, me) {
    if (!me.owner) return ask.no("Only the owner can retry a failed note.")
    const projectId = ask.id(x.project)
    const noteId = ask.id(x.id)
    const retrySeq = ask.num(x.retrySeq, 0, Number.MAX_SAFE_INTEGER)
    if (!Number.isInteger(retrySeq)) return ask.no("That retry generation is invalid.")

    const p = get("project", projectId)
    if (!p || p.archived) return ask.no("That workspace is not available.")
    const m = get("message", noteId)
    if (!m || m.project !== p.id) return ask.no("There is no such note.")
    if (!isOwnerNote(m)) return ask.no("Only direct owner notes can be retried here.")
    if (m.note !== "open" || m.state !== "failed") return ask.no("That note is not waiting for a retry.")
    if (p.reading?.includes(m.id)) return ask.no("That note is being read right now.")
    if ((m.retrySeq ?? 0) !== retrySeq) return ask.no("That note was already retried.")

    save("message", {
      ...m,
      missed: undefined,
      state: undefined,
      retrySeq: (m.retrySeq ?? 0) + 1,
    })
    return { ok: true }
  },
} satisfies Orders
