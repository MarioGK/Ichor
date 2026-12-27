import type { Quest, QuestHelp } from "./types.ts"

/** Retry only identifiable transport failures. The stored attempt survives restarts and
 * uses the ordinary repair budget. Every repeat takes the diagnostic path. */
export function reconnect(q: Quest, help: QuestHelp, now = Date.now(), incident?: string): QuestHelp | undefined {
  if (help.state !== "looking" || help.total || help.blocked || help.mustAsk || help.case || help.pending
    || help.after !== undefined || help.afterId !== undefined || help.forIchor || help.until !== undefined
    || q.wants || q.pushed || q.broke || q.undo || q.questions?.some(x => x.state === "open")) return
  if (!transportFailure(q) || help.tried?.some(t => t.do === "wait" && t.text === reconnectText)) return
  const attempt = { n: help.n, at: now, key: "error", do: "wait", text: reconnectText, incident }
  return {
    ...help, state: "waiting", total: 1, until: now + 15_000,
    reasons: [...help.reasons, { key: "error", tries: 1 }],
    tried: [...help.tried ?? [], attempt],
  }
}

const reconnectText = "Connection interrupted. Retrying in 15 seconds."

function transportFailure(q: Quest) {
  const why = q.why ?? ""
  if (!/\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ECONNREFUSED|connection reset by peer|temporary failure in name resolution)\b/i.test(why)
    || /auth|denied|permission|approval|credential|forbidden|quota|payment|billing|balance|owner|password|key|token|\b40[13]\b/i.test(why)) return
  return true
}

/** Only the stored single transport timer can be rechecked as a retry. */
export function reconnectWait(q: Quest) {
  const h = q.help
  const last = h?.tried?.at(-1)
  return q.state === "stuck" && h?.state === "waiting" && last?.n === h.n && last.do === "wait" && last.text === reconnectText
}

export function dueReconnect(q: Quest) {
  const h = q.help
  return reconnectWait(q) && h?.until !== undefined && h.until <= Date.now()
    && !h.question && !h.case && !!transportFailure(q)
}

export function matchesReconnect(q: Quest, key: string | undefined) {
  const last = q.help?.tried?.at(-1)
  // Timers written before the ledger did not store an incident key.
  return !!key && !!last && (!("incident" in last) || last.incident === key)
}
