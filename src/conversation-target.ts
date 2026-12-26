import { all, get } from "./store.ts"
import type { Cite, Message, Quest, ReplyRef } from "./types.ts"

export function localNumber(project: string, n: number): Quest | undefined {
  if (!Number.isSafeInteger(n) || n < 1) return
  const matches = all("quest").filter(q => q.project === project && q.n === n)
  return matches.length === 1 ? matches[0] : undefined
}

export function localQuest(project: string, id: string) {
  const q = get("quest", id)
  return q?.project === project ? q : undefined
}

// A state line carries both pointers. Neither half may repair the other.
export function localReference(project: string, ref: ReplyRef | Cite) {
  if (ref.project !== undefined && ref.project !== project) return false
  if (ref.quest !== undefined && !localQuest(project, ref.quest)) return false
  if (ref.message !== undefined) {
    const m = get("message", ref.message)
    if (!m || m.project !== project || m.wake || !localOutcomes(m)) return false
    if (ref.quest !== undefined && m.quest !== ref.quest) return false
  }
  if ("task" in ref && ref.task !== undefined && (!ref.quest || get("task", ref.task)?.quest !== ref.quest)) return false
  return true
}

export function localOutcomes(m: Message) {
  if (m.quest && m.became?.quest && m.quest !== m.became.quest) return false
  return [m.quest, m.became?.quest, ...(m.became?.also ?? []).map(a => a.quest)]
    .every(id => id === undefined || !!localQuest(m.project, id))
}
