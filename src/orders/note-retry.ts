import { id, no, num, workspace } from "../asked.ts"
import { isOwnerNote } from "../decide.ts"
import type { Orders } from "../orders.ts"
import { get, save } from "../store.ts"

export const orders = {
  "note.retry"(x, me) {
    if (!me.owner) return no("Only the owner can retry a note.")
    const p = workspace(x.project)
    const m = get("message", id(x.id))
    const seq = num(x.retrySeq, 0, Number.MAX_SAFE_INTEGER - 1)
    if (!Number.isInteger(seq)) return no("That retry number is invalid.")
    if (p.archived || !m || m.project !== p.id || m.other || !isOwnerNote(m)
      || m.note !== "open" || m.state !== "failed" || p.reading?.includes(m.id)
      || (m.retrySeq ?? 0) !== seq) {
      return no("This note is no longer available to retry.")
    }
    // No await between checking the generation and saving it, even across devices.
    save("message", { ...m, state: undefined, missed: 0, retrySeq: seq + 1 })
  },
} satisfies Orders
