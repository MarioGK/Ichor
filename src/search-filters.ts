import type { Me } from "./auth.ts"
import { provenRows } from "./proven.ts"
import { questAttribution } from "./quest-attribution.ts"
import { readQuestFilters, type QuestFilters } from "./search-language.ts"
import { get } from "./store.ts"
import type { Quest, Task } from "./types.ts"

export function readFilters(value: unknown) {
  if (value === undefined) return
  const filters = readQuestFilters(value)
  if (!filters) throw new Error("Invalid quest filters.")
  return filters
}

/** The quest and its tasks have already passed through the reader's search projection. */
export function matchesQuest(me: Me, q: Quest, filters: QuestFilters, tasks: Task[] = []) {
  if (filters.state && q.state !== filters.state) return false
  if (filters.range) {
    const at = filters.state === "delivered" ? q.ended : q.at
    if (!at || !Number.isSafeInteger(at) || at < filters.range.from || at >= filters.range.until) return false
  }
  if (filters.owner) {
    // Owner search reads stored quests, so resolve the same sources as shared.ownerQuest.
    const rows = me.owner
      ? questAttribution(q, m => m.project === q.project && !m.wake, id => !!get("user", id))
      : q.attribution
    const by = rows?.find(row => row.role === "requester")?.by
    if (!by || (by === me.id) !== (filters.owner === "mine")) return false
  }
  if (filters.screenshots !== undefined) {
    const pictures = !!q.shots?.length || !!q.proofs?.some(p => p.shot)
      || provenRows(q, tasks).some(row => row.proofs.some(p => p.shot))
    if (pictures !== filters.screenshots) return false
  }
  return true
}
