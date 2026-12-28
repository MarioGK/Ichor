import type { Message } from "./types.ts"

export function questionVersion(note: Message) {
  // Keep the question and its choices out of persistent reply metadata.
  const fields: unknown[] = [note.project, note.at, note.to, note.text, note.answers]
  // Keep existing drafts valid when neither chat scope nor a suggestion was recorded.
  if (note.questChat || note.suggestion) fields.push(note.questChat, note.suggestion)
  const rich = note.options !== undefined || note.multi !== undefined
  if (rich) fields.push(note.options, note.multi)
  const source = JSON.stringify(fields)
  let hash = 2166136261
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619)
  return (rich ? "rich/" : "") + note.at + "/" + hash
}
