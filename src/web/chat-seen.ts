/** Tracks when this device last showed a workspace's chat, and picks the newest unseen God answer. */
import type { Message } from "../types.ts"

// Keep the existing device timestamps across the change of home page.
const keyOf = (projectId: string) => `chat-seen:${projectId}`

export function chatSeenAt(projectId: string): number {
  try {
    const raw = localStorage.getItem(keyOf(projectId)) ?? localStorage.getItem(`atlas-chat-seen:${projectId}`)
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
    if (m.project !== projectId || m.from !== "god" || m.quest || m.questChat || m.todos) continue
    if (!m.text.trim() && !m.suggest) continue
    if (!newest || m.at > newest.at || (m.at === newest.at && m.id.localeCompare(newest.id) > 0)) {
      newest = m
    }
  }
  if (!newest || newest.at <= seenAt) return undefined
  return newest
}

const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/

/** Convert Markdown tables into plain readable prose so the banner never shows "| Quest | What you get |---|". */
function flattenMarkdownTables(text: string): string {
  const lines = text.split(/\r?\n/)
  const out: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const next = lines[i + 1]
    // Detect standard GFM table: header row with pipes followed by |---|---| separator
    if (line.includes("|") && next !== undefined && TABLE_SEP_RE.test(next)) {
      i += 2 // skip header and separator rows
      const rowPhrases: string[] = []
      while (i < lines.length && lines[i]!.includes("|") && !TABLE_SEP_RE.test(lines[i]!)) {
        const cells = lines[i]!
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map(c => c.trim())
          .filter(Boolean)
        if (cells.length) {
          rowPhrases.push(cells.length >= 2 ? `${cells[0]} — ${cells.slice(1).join(", ")}` : cells[0]!)
        }
        i++
      }
      if (rowPhrases.length) out.push(rowPhrases.join("; "))
      continue
    }
    if (TABLE_SEP_RE.test(line)) {
      i++
      continue
    }
    // Single stray pipe-formatted line without a separator
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim()).filter(Boolean)
      if (cells.length) out.push(cells.join(" — "))
      i++
      continue
    }
    out.push(line)
    i++
  }

  return out.join(" ")
}

/** One-line preview of a God answer (tables converted to words, never raw pipes). */
export function oneLineReply(m: Message): string {
  const raw = m.text.trim() || m.suggest?.why || "New answer from the God"
  const noCode = raw.replace(/```[\s\S]*?```/g, " ")
  const flat = flattenMarkdownTables(noCode)
  return flat
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*`#>]/g, "")
    .replace(/\s*\|\s*/g, " — ")
    .replace(/\s+/g, " ")
    .trim()
}
