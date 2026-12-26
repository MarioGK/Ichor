import { get } from "./store.ts"
import type { Message } from "./types.ts"

/**
 * True only for a note written by the owner directly:
 * from "you", no habit or to-do, no hops, not back, not wake, and by empty or a user with role "owner" (or key id "owner").
 */
export function isOwnerNote(m: Pick<Message, "from" | "by" | "habit" | "hops" | "back" | "wake" | "todo">): boolean {
  if (m.from !== "you") return false
  if (m.wake || m.todo || m.habit || m.back) return false
  if (m.hops !== undefined && m.hops > 0) return false
  if (!m.by) return true
  if (get("project", m.by)) return false
  const u = get("user", m.by)
  if (u) return u.role === "owner"
  return m.by === "owner"
}

/** Also works between startup writes, while the original still names its room. */
export function archivedNote(m: Message & { room?: string }): boolean {
  return !!m.room && !!get("room", m.room)?.archived && m.note === "open" && isOwnerNote(m)
}
