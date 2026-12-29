import { restrictedMetadata } from "../../answer-suggestion.ts"
import { editableRecommendation, questionPartText } from "../../question-recommendation.ts"
import { suggestedReply } from "../../god-suggestion.ts"
import { openGodQuestion, questionVersion } from "../decisions.ts"
import { snippet } from "../../reply.ts"
import { isOwner } from "../../rights.ts"
import type { State } from "../live.ts"
import type { DraftReply, Target } from "../outbox.ts"

// Compare the request held by the answer session with the latest server documents.
// A quest card alone does not identify which of its questions the writer meant.
export function replySuggestion(s: Pick<State, "project" | "message" | "quest" | "user" | "me">, re: DraftReply, target: Target) {
  const m = s.message.find(item => item.id === re.message)
  if (!s.me || !isOwner(s.me) || !m || m.from !== "god" || !m.asks || m.notice ||
    m.project !== target.project || m.questChat !== target.questChat ||
    (re.question ? re.question !== questionVersion(m) : re.text !== snippet(m.text) && re.text !== m.text) ||
    !s.project.some(p => p.id === m.project && !p.archived)) return
  if (m.question) {
    const q = s.quest.find(q => q.id === m.quest && q.project === m.project)
    const matches = q?.questions?.filter(x => x.id === m.question)
    const question = matches?.length === 1 ? matches[0] : undefined
    if (!q || q.state === "paused" || q.state === "stopped" || q.state === "delivered" || !question ||
      question.state !== "open" || question.parts.length !== 1) return
    const part = question.parts[0]!
    if (m.answers?.length || restrictedMetadata(m) || q.may) return
    // A persisted chat card can predate the current question. Check the full message, including its heading.
    const body = questionPartText(part)
    if (m.text !== body && !m.text.endsWith("\n" + body)) return
    const suggestion = editableRecommendation(part, question, m.text)
    if (suggestion) return { suggestion, identity: JSON.stringify([s.me.id, m, question]) }
    return
  }
  const suggestion = suggestedReply(m)
  if (!suggestion || (m.questChat && !s.quest.some(q => q.project === m.project && q.id === m.questChat))) return
  if (openGodQuestion(s.me, s.project, s.user, s.message, m)) {
    return { suggestion, identity: JSON.stringify([s.me.id, m]) }
  }
}
