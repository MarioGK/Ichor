/** Retry in place, keeping the original author, workspace and completed work. */
import * as v from "valibot"
import * as ask from "../asked.ts"
import { confirmOutcome } from "../god/confirm-outcome.ts"
import { mayRetryNote } from "../note-retry.ts"
import type { Orders } from "../orders.ts"
import { get, save } from "../store.ts"

export const orders = {
  "note.retry"(x, me) {
    if (Object.keys(x).some(k => k !== "project" && k !== "id" && k !== "retrySeq" && k !== "sameAs")) return ask.no("Unexpected retry field.")
    const projectId = ask.id(x.project)
    const noteId = ask.id(x.id)
    const retrySeq = ask.num(x.retrySeq, 0, Number.MAX_SAFE_INTEGER)
    if (!Number.isSafeInteger(retrySeq) || retrySeq >= Number.MAX_SAFE_INTEGER) return ask.no("That retry generation is invalid.")

    const p = get("project", projectId)
    if (!p || p.archived) return ask.no("That workspace is not available.")
    const m = get("message", noteId)
    if (!m || m.project !== p.id || !mayRetryNote(me, m)) return ask.no("There is no such note.")
    if (m.note !== "open" || m.state !== "failed") return ask.no("That note is not waiting for a retry.")
    if (p.reading?.includes(m.id)) return ask.no("That note is being read right now.")
    if ((m.retrySeq ?? 0) !== retrySeq) return ask.no("That note was already retried.")

    if (Object.hasOwn(x, "sameAs")) {
      const match = v.safeParse(v.strictObject({
        quest: ask.vId, n: ask.vInt(1, Number.MAX_SAFE_INTEGER), note: ask.vId, key: ask.vText(256),
        request: ask.vText(20_000), change: ask.vText(20_000), subject: ask.vText(500), outcome: ask.vText(500),
      }), x.sameAs)
      if (!match.success || !confirmOutcome(p, m, me, match.output)) return ask.no("I couldn’t verify that both messages belong to the same quest. The request stays open.")
      return { ok: true }
    }

    save("message", {
      ...m,
      missed: undefined,
      state: undefined,
      retrySeq: (m.retrySeq ?? 0) + 1,
    })
    return { ok: true }
  },
} satisfies Orders
