import { restrictedMetadata, safeSuggestion } from "./answer-suggestion.ts"
import type { Message } from "./types.ts"

export function godSuggestion(text: string, raw: unknown) {
  return safeSuggestion(raw, { kind: "asked", about: "other", parts: [{ text, choices: [] }] })
}

export function writtenAsk(reply: string, a: { reply?: unknown; asks?: unknown; answers?: unknown }) {
  if (!reply || restrictedMetadata(a) || a.asks !== true || typeof a.reply !== "string" || reply !== a.reply.trim() ||
    !Array.isArray(a.answers) || a.answers.length !== 1) return
  return godSuggestion(reply, a.answers[0])
}

export function suggestedReply(note: Message) {
  if (note.from !== "god" || restrictedMetadata(note) || !note.asks || note.question || note.answers?.length || !note.suggestion) return
  return godSuggestion(note.text, note.suggestion)
}
