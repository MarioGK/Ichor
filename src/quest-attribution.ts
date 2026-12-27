import type { Kept } from "./engine/kept.ts"
import type { Note } from "./god/shared.ts"
import { get } from "./store.ts"
import type { Message, Quest, QuestAttribution } from "./types.ts"

const time = (at: number) => Number.isSafeInteger(at) && at > 0 && at <= 8.64e15

/** Resolve from the store before projection. A hidden first wish never promotes a later speaker. */
export function questAttribution(q: Quest, canRead: (m: Message) => boolean, canName: (id: string) => boolean): QuestAttribution[] {
  const rows: QuestAttribution[] = []
  const account = (id?: string): id is string =>
    typeof id === "string" && !!id.trim() && get("user", id)?.id === id && !get("project", id) && canName(id)
  function source(id: string) {
    if (typeof id !== "string" || !id.trim()) return
    const m = get("message", id)
    return m && m.id === id && m.project === q.project && time(m.at) ? m : undefined
  }
  function human(m: Note): m is Message & { by: string } {
    return m.from === "you" && !m.inferredSender && !m.habit && !m.manualHabit && !m.todo && !m.wake && !m.notice
      && !m.other && !m.back && m.hops === undefined && !m.tidyOnly && !m.routineLaunch && !m.routineModel && !m.routineUsedModel
      && account(m.by) && canRead(m)
  }

  const used = new Set<string>()
  function original(root: Kept) {
    if (!time(root.at)) return
    // Private amendments append to notes. Older posts have only the original links,
    // wished time and retained amendments to distinguish them.
    const changes = new Set(root.better?.flatMap(b => b.notes ?? []))
    const ids = root.posting ? root.notes?.slice(0, root.posting.notes) : root.notes?.filter(id => !changes.has(id))
    for (const id of ids ?? []) used.add(id)
    const notes = (ids ?? []).map(source)
    const at = root.wished ?? (notes.length && notes.every(Boolean) ? Math.min(...notes.map(m => m!.at)) : 0)
    const first = notes.filter((m): m is Message => !!m && m.at === at)
    const wish = first[0]
    if (wish && at <= root.at && human(wish) && first.slice(1).every(m => m.by === wish.by && human(m))) {
      rows.push({ role: "requester", by: wish.by, at })
    }

    const creators = new Set(root.events?.filter(e => e.what === "posted" && e.at === root.at && e.who).map(e => e.who))
    if (root.posting?.creator) creators.add(root.posting.creator)
    const [by] = creators
    if (creators.size === 1 && account(by)) rows.push({ role: "creator", by, at: root.at })
  }

  function contributions(item: Quest, before = Infinity) {
    if (!time(item.at)) return
    for (const b of item.better ?? []) {
      if (b.from || !time(b.at) || b.at < item.at || b.at >= before) continue
      const authors = new Set<string>()
      for (const id of b.notes ?? []) {
        const m = source(id)
        if (!m || m.at > b.at || used.has(id) || !human(m)) continue
        used.add(id)
        authors.add(m.by)
      }
      for (const by of authors) rows.push({ role: "contributor", by, at: b.at })
    }
    // improve also writes "added". Only a direct action is independent evidence.
    const seen = new Set<string>()
    for (const e of item.events ?? []) {
      if (e.what !== "added" || !e.direct || !time(e.at) || e.at < item.at || e.at >= before || !account(e.who)) continue
      const key = JSON.stringify([e.at, e.who, e.why])
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({ role: "contributor", by: e.who, at: e.at })
    }
  }

  if (!q.part || q.part.from === q.id) original(q)
  else {
    // Siblings can exist before the final write of the first part. Campaign membership alone proves nothing.
    const root = get("quest", q.part.from)
    if (root && root.project === q.project && root.at <= q.at && (!root.part || root.part.from === root.id)
      && (!root.campaign || root.campaign.id === q.campaign?.id)) {
      original(root)
      contributions(root, q.at)
    }
  }
  contributions(q)
  return rows.sort((a, b) => a.at - b.at)
}
