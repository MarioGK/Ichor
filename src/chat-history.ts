import type { Message } from "./types.ts"

export const CHAT_PAGE = 300
export const REACH_MAX = 5_000

/** Only the newest page is contiguous. Older pending messages can be anywhere. */
export function historyStart(messages: Iterable<Message>): Record<string, number> {
  const count = new Map<string, number>()
  const starts = new Map<string, number>()
  for (const m of [...messages].sort((a, b) => b.at - a.at)) {
    if (m.questChat) continue
    const n = (count.get(m.project) ?? 0) + 1
    if (n > CHAT_PAGE) continue
    count.set(m.project, n)
    starts.set(m.project, m.at)
  }
  return Object.fromEntries(starts)
}
