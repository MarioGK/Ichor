import { restrictedMetadata } from "./answer-suggestion.ts"
import { editableRecommendation, markedAnswer, recommendedChoice, RECOMMENDATION_SUFFIX, writtenRecommendation } from "./question-recommendation.ts"
import { quickAnswers } from "./quick-answer.ts"
import type { Message } from "./types.ts"

export function godSuggestion(text: string, raw: unknown) {
  return writtenRecommendation(raw, { kind: "asked", about: "other", parts: [{ text, choices: [] }] })
}

export function writtenAsk(reply: string, a: {
  reply?: unknown; asks?: unknown; answers?: unknown; options?: unknown; suggestion?: unknown
}) {
  if (!reply || restrictedMetadata(a) || a.asks !== true || typeof a.reply !== "string" || reply !== a.reply.trim() ||
    (a.options !== undefined && (!Array.isArray(a.options) || a.options.length)) ||
    (a.answers !== undefined && !Array.isArray(a.answers))) return
  // Never reinterpret rejected choices or a rewritten reply as permission to propose text.
  if (a.answers?.length) return a.answers.length === 1 ? godSuggestion(reply, a.answers[0]) : undefined
  return godSuggestion(reply, "suggestion" in a ? a.suggestion : { text: markedAnswer(reply) })
}

export function godRecommendedChoice(text: string, choices: string[]) {
  const marker = markedAnswer(text)
  if (!marker) return recommendedChoice({ text, choices })
  if (choices.includes(marker)) return marker
  const matching = choices.filter(label => label.replace(RECOMMENDATION_SUFFIX, "").toLowerCase() === marker.toLowerCase())
  return matching.length === 1 ? matching[0] : undefined
}

export function suggestedReply(note: Message) {
  if (note.from !== "god" || restrictedMetadata(note) || !note.asks || note.question || note.notice) return
  const choices = note.answers ?? quickAnswers(note.options)
  if (!choices.length) return godSuggestion(note.text, note.suggestion)
  const part = { text: note.text, choices, recommended: godRecommendedChoice(note.text, choices) }
  return editableRecommendation(part, { kind: "asked", about: "other", parts: [part] })
}
