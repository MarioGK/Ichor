/** A source write can change quest previews without a quest write. Track even missing targets
 * (a reply can become readable when its parent arrives). Never cache a viewer's rows here. */
import type { Kept } from "./engine/kept.ts"
import { all, get } from "./store.ts"
import type { Change, Quest } from "./types.ts"

const dependencies = new Map<string, Set<string>>()
const readers = new Map<string, Set<string>>()
const accounts = new Map<string, string>()
let ready = false

function index(id: string) {
  for (const key of dependencies.get(id) ?? []) {
    const ids = readers.get(key)!
    ids.delete(id)
    if (!ids.size) readers.delete(key)
  }
  dependencies.delete(id)
  const q = get("quest", id) as Kept | undefined
  if (!q) return
  const keys = new Set<string>()
  dependencies.set(id, keys)
  const add = (key: string) => {
    if (keys.has(key)) return false
    keys.add(key)
    if (!readers.has(key)) readers.set(key, new Set())
    readers.get(key)!.add(id)
    return true
  }
  if (q.part && q.part.from !== id) add("quest " + q.part.from)
  if (q.posting?.creator) add("user " + q.posting.creator)
  for (const e of q.events ?? []) if ((e.direct || e.what === "posted") && e.who) add("user " + e.who)
  const pending = [...(q.notes ?? []), ...(q.better?.flatMap(b => b.notes ?? []) ?? [])]
  while (pending.length) {
    const mid = pending.pop()!
    if (!add("message " + mid)) continue
    const m = get("message", mid)
    if (!m) continue
    if (m.by) add("user " + m.by)
    if (m.about) pending.push(m.about)
    if (m.quest) add("quest " + m.quest)
    if (m.became?.quest) add("quest " + m.became.quest)
    for (const a of m.became?.also ?? []) add("quest " + a.quest)
    if (m.re?.message) pending.push(m.re.message)
    if (m.re?.quest) add("quest " + m.re.quest)
    for (const cite of m.cites ?? []) {
      if (cite.message) pending.push(cite.message)
      if (cite.quest) add("quest " + cite.quest)
      if (cite.task) add("task " + cite.task)
    }
  }
}

export function affectedQuests(c: Change): Quest[] {
  if (c.kind !== "message" && c.kind !== "user" && c.kind !== "quest" && c.kind !== "task") return []
  const id = "gone" in c ? c.gone : c.doc.id
  if (!ready) {
    for (const q of all("quest")) index(q.id)
    ready = true
  }
  if (c.kind === "user") {
    // Presence writes do not change identity visibility.
    if ("gone" in c) accounts.delete(id)
    else if (accounts.get(id) === c.doc.role) return []
    else accounts.set(id, c.doc.role)
  }
  if (c.kind === "quest") index(id)
  const affected = new Set(readers.get(c.kind + " " + id))
  if (c.kind === "quest") affected.delete(id)
  if (c.kind === "message") for (const qid of affected) index(qid)
  // A cut inherits the original quest's sources.
  for (const qid of affected) {
    for (const child of readers.get("quest " + qid) ?? []) {
      if (get("quest", child)?.part?.from === qid && !(c.kind === "quest" && child === id)) affected.add(child)
    }
  }
  return [...affected].flatMap(qid => get("quest", qid) ?? [])
}
