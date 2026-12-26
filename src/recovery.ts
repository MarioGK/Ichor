import type { Quest, QuestHelp } from "./types.ts"

/** Retry only identifiable transport failures. The stored attempt survives restarts and
 * uses the ordinary repair budget. Every repeat takes the diagnostic path. */
export function reconnect(q: Quest, help: QuestHelp, now = Date.now()): QuestHelp | undefined {
  if (help.state !== "looking" || help.total || help.blocked || help.mustAsk || help.case || help.pending
    || q.wants || q.pushed || q.broke || q.undo || q.questions?.some(x => x.state === "open")) return
  const why = q.why ?? ""
  if (!/\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ECONNREFUSED|connection reset by peer|temporary failure in name resolution)\b/i.test(why)
    || /auth|denied|permission|approval|credential|forbidden|quota|payment|billing|balance|owner|password|key|token|\b40[13]\b/i.test(why)) return
  return {
    ...help, state: "waiting", total: 1, until: now + 15_000,
    reasons: [...help.reasons, { key: "error", tries: 1 }],
    tried: [...help.tried ?? [], { n: help.n, at: now, key: "error", do: "wait", text: "Connection interrupted. Retrying in 15 seconds." }],
  }
}
