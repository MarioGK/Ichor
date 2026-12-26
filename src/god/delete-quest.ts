import { ownerOnlyMessage } from "../member.ts"
import { settlesAsk } from "../needs.ts"
import { deletionAuthor } from "../owner-action.ts"
import { deleteQuest, tellChat } from "../quests.ts"
import { all, get } from "../store.ts"
import type { Message, Project, Quest, Question } from "../types.ts"
import { close, freshAt } from "./shared.ts"

export const DELETE_RULE = 'Owner explicitly deletes one quest: "steer":[{"quest":N,"do":"delete","note":"id"}] only. If ambiguous ask which quest.'

// Match the entire request. Never search quotes, agent output, cited text or the model's summary.
const command = /^delete (?:quest\s*#?\s*|q|#)([1-9]\d*)[.!]*$/i
const contextual = /^delete (?:this|the) quest[.!]*$/i

function instruction(text: string) {
  return text.trim().replace(/^(?:can|could|would) you (?:please )?(.+)\?$/i, "$1")
    .replace(/^please\s+/i, "")
    .replace(/^(?:no[, ]+)?(?:keep (?:it as is|the way it is) and )?reject and /i, "")
}

const confirmation = /^(?:yes[, ]+)?delete it[.!]*$/i
const question = /^(?:should I |do you want (?:me )?to )?delete (?:quest\s*#?\s*|q|#)([1-9]\d*)(?:,? or keep it(?: as a cancel[l]?ed record)?)?\?$/i

function confirmedNumber(text: string) {
  return Number(question.exec(text.trim())?.[1])
}

function matchesQuestion(q: Quest, ask: Question) {
  return ask.state === "open" && ask.kind === "asked" && ask.about === "delete" && ask.parts.length === 1
    && confirmedNumber(ask.parts[0]!.text) === q.n
}

/** Only a direct, authenticated question submission has a target independent of a chat reply. */
export function deleteFromAnswer(q: Quest, ask: Question, text: string, actor: string) {
  if (ask.state !== "open" || ask.kind !== "asked") return
  const words = instruction(text)
  if (!contextual.test(words) && Number(command.exec(words)?.[1]) !== q.n
    && !(confirmation.test(text) && matchesQuestion(q, ask))) return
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
  if (ask.question && ask.quest) {
    const q = get("quest", ask.quest)
    const item = q?.questions?.find(x => x.id === ask.question)
    if (q && item?.state === "open" && ask.id === "ask-" + item.id && (!confirm || matchesQuestion(q, item))) return q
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
  const m = get("message", note.id)
  if (!m || m.project !== p.id || m.from !== "you") return false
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
  const stale = m.re?.message && (!ref || ref.project !== p.id || ref.at < freshAt(p)
    || (ref.question && !target?.questions?.some(x => x.id === ref.question && x.state === "open")))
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
