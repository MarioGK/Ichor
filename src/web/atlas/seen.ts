/** Tracks when this device last showed a workspace's chat, and picks the newest unseen God answer. */
import type { Message } from "../../types.ts"

const keyOf = (projectId: string) => `atlas-chat-seen:${projectId}`

export function chatSeenAt(projectId: string): number {
  try {
    const raw = localStorage.getItem(keyOf(projectId))
    const n = raw ? Number(raw) : 0
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

export function markChatSeen(projectId: string, at = Date.now()): void {
  try {
    const prev = chatSeenAt(projectId)
    const next = Math.max(prev, at, Date.now())
    localStorage.setItem(keyOf(projectId), String(next))
  } catch {}
}

/** Newest non-quest God answer in this workspace's chat that is newer than `seenAt`. */
export function latestUnseenReply(projectId: string, messages: Message[], seenAt: number): Message | undefined {
  let newest: Message | undefined
  for (const m of messages) {
    if (m.project !== projectId || m.room || m.from !== "god" || m.quest) continue
    if (!m.text.trim() && !m.suggest) continue
    if (!newest || m.at > newest.at || (m.at === newest.at && m.id.localeCompare(newest.id) > 0)) {
      newest = m
    }
  }
  if (!newest || newest.at <= seenAt) return undefined
  return newest
}

/** Plain one-line preview of a God answer for the Atlas banner. */
export function oneLineReply(m: Message): string {
  const raw = m.text.trim() || m.suggest?.why || "New answer from the God"
  return raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*`#>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
}
