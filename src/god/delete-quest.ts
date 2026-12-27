import { command, confirmation, confirmedNumber, contextual, instruction } from "../delete-request.ts"
import { ownerOnlyMessage } from "../member.ts"
import { settlesAsk } from "../needs.ts"
import { currentQuestion, questionCard, uniqueQuestion } from "../question-target.ts"
import { deletionAuthor, directAnswerActor } from "../owner-action.ts"
import { deleteQuest, tellChat } from "../quests.ts"
import { all, get } from "../store.ts"
import type { Message, Project, Quest, Question } from "../types.ts"
import { close, freshAt } from "./shared.ts"

export const DELETE_RULE = 'Owner explicitly deletes one quest: "steer":[{"quest":N,"do":"delete","note":"id"}] only. If ambiguous ask which quest.'

function matchesQuestion(q: Quest, ask: Question) {
  return ask.state === "open" && ask.kind === "asked" && ask.about === "delete" && ask.parts.length === 1
    && confirmedNumber(ask.parts[0]!.text) === q.n
}

/** Only a direct, authenticated question submission has a target independent of a chat reply. */
export function deleteFromAnswer(q: Quest, ask: Question, text: string, actionId: string) {
  if (ask.state !== "open" || ask.kind !== "asked") return
  const words = instruction(text)
  if (!contextual.test(words) && Number(command.exec(words)?.[1]) !== q.n
    && !(confirmation.test(text) && matchesQuestion(q, ask))) return
  const actor = directAnswerActor(actionId, q, ask, text)
  // A workspace Owner can answer the agent but cannot issue a deletion command.
  if (!actor) return
  if (!currentQuestion(q, ask)) return { ok: false, why: "This confirmation is no longer current." }
  const result = deleteQuest(q.project, q.id, actor)
  if (result.ok) tellChat(`deleted-answer-${ask.id}`, q.project, `Deleted quest ${q.n}.`)
  return result
}

function numbered(p: Project, n: number) {
  if (!Number.isSafeInteger(n)) return
  const matches = all("quest").filter(x => x.project === p.id && x.n === n)
  return matches.length === 1 ? matches[0] : undefined
}

function replyTarget(p: Project, m: Message, confirm: boolean) {
  if (!m.re?.message) {
    const id = m.re?.quest ?? m.about
    return !confirm && id ? get("quest", id) : undefined
  }
  const ask = get("message", m.re.message)
  if (!ask || ask.project !== p.id || ask.from !== "god" || !ask.asks || ask.notice || ask.other || ask.to || ask.about
    || ask.at < freshAt(p) || ask.at > m.at) return
  if (ask.question) {
    if (!ask.quest) return
    const q = get("quest", ask.quest)
    const item = q && uniqueQuestion(q, ask.question)
    if (q?.project === p.id && item?.state === "open" && questionCard(ask, q, item) && (!confirm || matchesQuestion(q, item))) return q
    return
  }
  const n = confirmedNumber(ask.text)
  if (!n) return
  const messages = all("message").filter(x => x.project === p.id)
  const byId = new Map(messages.map(x => [x.id, x]))
  if (messages.some(x => x.id !== m.id && x.from === "you" && !x.habit && !x.todo && !x.wake
    && (x.by === "owner" || (x.by && get("user", x.by)?.role === "owner")) && settlesAsk(x, ask, byId))) return
  const q = numbered(p, n)
  if (q && q.at <= ask.at && (!ask.quest || ask.quest === q.id)) return q
}

/** A model may classify the request, but cannot supply its target or grant permission. */
export function consumeDeletion(p: Project, note: Message, proposed: unknown[] = []): boolean {
  p = get("project", p.id) ?? p
  const m = get("message", note.id)
  if (!m || note.project !== p.id || m.project !== p.id || m.from !== "you") return false
  if (m.note !== "open") return !!get("message", "delete-" + m.id)
  const text = instruction(m.text)
  const n = Number(command.exec(text)?.[1])
  const confirm = confirmation.test(text)
  const context = contextual.test(text)
  const target = n ? numbered(p, n) :
    confirm || context ? replyTarget(p, m, confirm) : undefined
  // A reply to an unrelated question may be a perfectly ordinary answer about a file.
  if (!target && confirm && m.re?.message) {
    const ask = get("message", m.re.message)
    if (!proposed.length && ask?.asks && !confirmedNumber(ask.text) && !ask.question) return false
    const q = ask?.quest ? get("quest", ask.quest) : undefined
    if (q && ask?.question && q.questions?.some(x =>
      x.id === ask.question && x.state === "open" && !matchesQuestion(q, x))) return false
  }
  if (!n && !confirm && !context && !proposed.length && !/^(?:please )?delete (?:quests?(?:$|\s+#?\d)|q\d|#\d)/i.test(text)) return false

  const ref = m.re?.message ? get("message", m.re.message) : undefined
  const stale = m.at < freshAt(p) || (m.re?.message && (!ref || ref.project !== p.id
    || ref.at < freshAt(p) || ref.at > m.at || (ref.quest && ref.quest !== target?.id)
    || ((ref.question || ref.asks) && replyTarget(p, m, confirm)?.id !== target?.id)))
  const actor = deletionAuthor(m)
  let line = "Nothing deleted. Only an authenticated owner can delete a quest."
  let ok = false
  if (actor) {
    line = "Nothing deleted. Send “Delete quest” followed by one current quest number."
    if (!stale && target && target.project === p.id && target.at <= m.at && (!m.about || m.about === target.id)
      && (!m.re?.quest || m.re.quest === target.id) && (!m.re?.project || m.re.project === p.id)
      && proposed.every(value => value === target.n)) {
      const result = deleteQuest(p.id, target.id, actor)
      ok = result.ok
      line = ok ? `Deleted quest ${target.n}.` : `Quest ${target.n} was not deleted. ${result.why ?? "Try again later."}`
    }
  }
  close(m, ok ? "steer" : "answer", undefined, line)
  tellChat("delete-" + m.id, p.id, line, ownerOnlyMessage(m) ? { ownerOnly: true } : undefined)
  return true
}
