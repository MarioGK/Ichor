import { command, confirmedNumber, instruction } from "./delete-request.ts"
import { all, get } from "./store.ts"
import type { Message, Quest, Question } from "./types.ts"

export function uniqueQuestion(q: Quest, id: string) {
  const matches = q.questions?.filter(x => x.id === id)
  return matches?.length === 1 ? matches[0] : undefined
}

// Immutable request fields only. Delivery bookkeeping and corrections change independently.
export function requestKey(q: Quest, x: Question) {
  const { atRunCount, atTextHash } = x as Question & { atRunCount?: number; atTextHash?: string }
  return JSON.stringify([q.project, q.id, q.at, x.id, x.n, x.at, x.server, x.thread, x.who, x.task,
    x.kind, x.about, x.secret, x.parts, atRunCount, atTextHash])
}

export function currentQuestion(q: Quest, x: Question) {
  const live = get("quest", q.id)
  const item = live && uniqueQuestion(live, x.id)
  return !!live && !!item && requestKey(live, item) === requestKey(q, x)
    && item.state === x.state && item.answerRevision === x.answerRevision && item.ownerAction === x.ownerAction
    && item.answer === x.answer && item.correction?.text === x.correction?.text
    && item.correction?.revision === x.correction?.revision && JSON.stringify(item.repeat) === JSON.stringify(x.repeat)
}

export function questionCard(m: Message, q: Quest, x: Question, settled = false) {
  return m.project === q.project && m.quest === q.id && m.question === x.id && m.from === "god"
    && !m.other && !m.to && !m.about && m.id === (settled ? "settled-" : "ask-") + x.id
    && (settled ? !!x.repeat && !m.asks : !!m.asks)
}

// Capture the resolved target at submission, before a God turn can be retried or delayed.
export function noteTarget(project: string, text: string, replyTo?: string, replyQuest?: string, about?: string, previousRevision?: number) {
  const ref = replyTo ? get("message", replyTo) : undefined
  const n = Number(command.exec(instruction(text))?.[1]) || (ref?.asks && confirmedNumber(ref.text))
  const numbered = n ? all("quest").filter(q => q.project === project && q.n === n) : []
  const id = n ? (numbered.length === 1 ? numbered[0]?.id : undefined) : ref?.quest ?? replyQuest ?? about
  const q = id ? get("quest", id) : undefined
  const item = q && ref?.question ? uniqueQuestion(q, ref.question) : undefined
  return JSON.stringify([replyTo, replyQuest, about, q?.id, q?.project, q?.at,
    ref && [ref.project, ref.from, ref.at, ref.text, ref.quest, ref.question, ref.asks, ref.to, ref.other, ref.about],
    q && item && [requestKey(q, item), previousRevision ?? item.answerRevision ?? 0]])
}

export function replyMatches(m: Message, q: Quest, x: Question) {
  if (m.project !== q.project || m.other || (m.about && m.about !== q.id)
    || (m.re?.project && m.re.project !== q.project) || (m.re?.quest && m.re.quest !== q.id)) return false
  if (!m.re?.message) return !m.re || m.re.quest === q.id
  const ref = get("message", m.re.message)
  return !!ref && ref.at <= m.at && questionCard(ref, q, x, !!x.repeat)
}
