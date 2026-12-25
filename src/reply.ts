/** Pure helpers for replies and unread marks. Shared by the server and the page (no server or React imports). */
import type { Message } from "./types.ts"

export const STATE_LINE = /^(stuck|wait|asking|push|done)-/

/** True when a message is a God's state line that belongs to a quest. */
export function isStateLine(m: Pick<Message, "id" | "from" | "quest">): boolean {
  return m.from === "god" && !!m.quest && STATE_LINE.test(m.id)
}

/** Storage key in `User.looked` for a workspace (`w:<id>`) or room (`r:<id>`). */
export function lookKey(x: { project?: string; room?: string }): string {
  return x.room ? `r:${x.room}` : `w:${x.project ?? ""}`
}

/** One plain line of at most `max` characters (default 160), cut at a word boundary. */
export function snippet(text: string, max = 160): string {
  const s = text.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim()
  if (!s || max <= 0) return ""
  if (s.length <= max) return s
  if (max === 1) return "…"
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

function cutHead(text: string, limit: number): string {
  if (text.length <= limit) return text.trimEnd()
  const slice = text.slice(0, limit)
  if (/\s/.test(text[limit]!)) return slice.trimEnd()
  const m = slice.match(/^([\s\S]*)\s+\S+$/)
  return (m && m[1]!.trim().length > 0 ? m[1]! : slice).trimEnd()
}

function cutTail(text: string, limit: number): string {
  if (text.length <= limit) return text.trimStart()
  const start = text.length - limit
  const slice = text.slice(start)
  if (/\s/.test(text[start - 1]!)) return slice.trimStart()
  const m = slice.match(/^\S+\s+([\s\S]*)$/)
  return (m && m[1]!.trim().length > 0 ? m[1]! : slice).trimStart()
}

/**
 * The raw text as written, and when longer than `max` (default 1500), about the first 1100
 * and last 300 characters (scaled proportionally for other limits) cut at words with "[...]" between them.
 */
export function exact(text: string, max = 1500): string {
  if (max <= 0) return ""
  if (text.length <= max) return text
  const sep = text.includes("\n") ? "\n[...]\n" : " [...] "
  if (max <= sep.length + 2) return text.slice(0, max)
  const budget = max - sep.length
  const headMax = Math.max(1, Math.floor(budget * (11 / 15)))
  const tailMax = Math.max(1, Math.min(budget - headMax, Math.floor(budget * (3 / 15))))
  const head = cutHead(text, headMax)
  const tail = cutTail(text, tailMax)
  return `${head}${sep}${tail}`
}
