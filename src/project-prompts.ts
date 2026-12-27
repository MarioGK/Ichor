/** Pending questions outside the chat window. Use raw history only to decide which safe rows to keep. */
import { isOwnerNote } from "./decide.ts"
import { settlesAsk } from "./needs.ts"
import { all, get } from "./store.ts"
import type { Message } from "./types.ts"

export function pendingPrompts(owned: ReadonlySet<string>) {
  const history = all("message").filter(m => owned.has(m.project))
  const byId = new Map(history.map(m => [m.id, m]))
  const replies = history.filter(m => isOwnerNote(m) && byId.get("status-" + m.id)?.from !== "god")
  const answered = new Set(history.map(m => m.projectAnswerTo).filter(Boolean))
  return (shown: Message) => {
    if (!owned.has(shown.project) || shown.from !== "god" || !shown.asks) return false
    if (shown.question) return true // Only open agent cards are projected.
    const m = byId.get(shown.id)
    if (!m || m.to || m.other || m.suggest || m.todos || m.questChat || answered.has(m.id)) return false
    if (m.about) return byId.get(m.about)?.note === "open"
    if (m.at < (get("project", m.project)?.fresh?.at(-1)?.at ?? 0)) return false
    return !replies.some(reply => settlesAsk(reply, m, byId))
  }
}
