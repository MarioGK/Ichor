import { get } from "./store.ts"
import type { Change, Message } from "./types.ts"

// The question can change or disappear without a write to the reply. Remember
// references only, never a projection or a reader's authorization.
const targets = new Map<string, string>()
const replies = new Map<string, Set<string>>()
const revisions = new Map<string, number>()
let revision = 0

export function answerRevision(project?: string) {
  return project === undefined ? revision : revisions.get(project) ?? 0
}

export function affectedAnswers(c: Change): Message[] {
  if (c.kind !== "message") return []
  const id = "gone" in c ? c.gone : c.doc.id
  const old = targets.get(id)
  const target = "doc" in c && c.doc.from === "you" && c.doc.re?.from === "god" ? c.doc.re.message : undefined
  if (old && old !== target) {
    targets.delete(id)
    const ids = replies.get(old)
    ids?.delete(id)
    if (!ids?.size) replies.delete(old)
  }
  if (target && target !== old) {
    targets.set(id, target)
    const ids = replies.get(target) ?? new Set<string>()
    ids.add(id)
    replies.set(target, ids)
  }
  const affected = new Set(replies.get(id))
  if (id.startsWith("status-")) affected.add(id.slice(7))
  for (const key of [old, target]) {
    if (key && get("message", key)?.asks) for (const other of replies.get(key) ?? []) affected.add(other)
  }
  affected.delete(id)
  const rows: Message[] = []
  for (const key of affected) {
    const m = get("message", key)
    if (!m || m.wake || !targets.has(key)) continue
    rows.push(m)
    // Reconnect from a full snapshot if an unchanged row may now be hidden.
    revisions.set(m.project, ++revision)
  }
  return rows
}
