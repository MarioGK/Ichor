import { localNumber, localOutcomes, localQuest, localReference } from "../conversation-target.ts"
import { member, seen } from "../member.ts"
import { get } from "../store.ts"
import type { Message, Project, RunTurn } from "../types.ts"

export function validSource(p: Project, m: Message) {
  if (m.project !== p.id || m.from !== "you" || !localOutcomes(m)) return false
  if (m.re && !m.re.message && !m.re.quest) return false
  if (m.about !== undefined && !localQuest(p.id, m.about)) return false
  if (m.about && m.re?.quest && m.about !== m.re.quest) return false
  const direct = m.about ?? m.re?.quest
  const cited = new Set(m.cites?.flatMap(c => c.quest ? [c.quest] : []))
  if (direct && cited.size === 1 && !cited.has(direct)) return false
  if (m.done && !validTurn(p, { notes: [m.id], done: m.done })) return false
  if (m.wake && !localQuest(p.id, m.wake.quest)) return false
  const reader = m.by && get("user", m.by)?.role === "guest" ? seen({ id: m.by, owner: false, session: "" }) : undefined
  if (reader && !reader.gods.has(p.id) && (m.about || m.re || m.cites?.length || m.quest)) return false
  for (const ref of [...(m.re ? [m.re] : []), ...(m.cites ?? [])]) {
    if (!localReference(p.id, ref)) return false
    if (!reader) continue
    if ("where" in ref && (ref.agent || ref.turn !== undefined || ref.change)) return false
    if (ref.message && !member(reader, "message", get("message", ref.message)!)) return false
  }
  return true
}

// Old entries only recorded the display number. Once an ID is recorded it must
// still agree with the local lookup, even after a restart or a deletion.
export function validTurn(p: Project, turn: Pick<RunTurn, "notes" | "done" | "held">) {
  const matches = (n: number, id?: string) => {
    const q = localNumber(p.id, n)
    return !!q && (id === undefined || q.id === id)
  }
  const sources = (ids: string[]) => ids.every(id => {
    const m = get("message", id)
    return m?.project === p.id && m.from === "you" && localOutcomes(m)
  })
  return turn.notes.length > 0 && sources(turn.notes)
    && (turn.done.quests ?? []).every(d => matches(d.n, d.questId) && sources(d.notes))
    && (turn.done.steers ?? []).every(d => matches(d.quest, d.questId) && sources(d.notes)
      && (d.resultId === undefined || !!localQuest(p.id, d.resultId)))
    && (turn.held ?? []).every(h => matches(h.near, h.nearId) && sources(h.notes)
      && (h.chain === undefined || !!localQuest(p.id, h.chain)))
}

export function mentioned(text: string) {
  return [...new Set(Array.from(text.matchAll(/\b(?:quests?\s*#?|q)(\d+)\b/gi), match => Number(match[1])))]
}
