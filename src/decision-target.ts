import { localNumber } from "./conversation-target.ts"
import { get } from "./store.ts"

// Only the digest goes in the existing private say receipt. Bind the pending
// version as well as the number, which can be reused after permanent deletion.
export function decisionTarget(project: string, text: string, reply?: string, quest?: string, about?: string, chat?: string) {
  const parent = reply ? get("message", reply) : undefined
  const words = parent?.asks ? text + " " + parent.text : text
  const numbers = new Set(Array.from(words.matchAll(/(?:\b(?:quest\s*#?|q)|#)\s*(\d+)\b/gi), m => Number(m[1])))
  if (numbers.size > 1) return
  const n = [...numbers][0]
  const id = chat ?? about ?? quest ?? parent?.quest
  const q = n !== undefined ? localNumber(project, n) : id ? get("quest", id) : undefined
  if (!q || q.project !== project || [chat, about, quest, parent?.quest].some(x => x && x !== q.id)) return
  return JSON.stringify([chat, q.project, q.id, q.n, q.at, q.state, q.round, q.outcomeId, q.waitSeq,
    q.plan, q.goal, q.commit, q.onto, q.built, q.behind, q.pushed, q.before, q.events?.at(-1),
    ...(/\b(first|priority|critical|high|normal|low)\b/i.test(words) ? [q.priority, q.priorityReason, q.projectFirst, q.first] : [])])
}
