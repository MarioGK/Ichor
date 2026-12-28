import { restrictedMetadata, unsafeQuestionText } from "./answer-suggestion.ts"
import { normalizeOptions } from "./question-options.ts"
import type { Message } from "./types.ts"
import { looksSecret } from "./secret.ts"

// The God supplies standalone choices. A bare answer anywhere sends the whole question to chat.
const bare = new Set(["yes", "no", "ok", "sim", "não"])

export function quickAnswers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const choices = new Set<string>()
  for (const answer of raw) {
    if (typeof answer !== "string") continue
    const label = answer.trim()
    // Fold only for comparison. Keep the God's wording and spacing on the button.
    const folded = label.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Cf}\p{Default_Ignorable_Code_Point}\s]/gu, "")
    if (bare.has(folded)) return []
    if (!folded || label.length > 30 || /[\x00-\x1f\x7f]/.test(label)) continue
    // wish() would mask this choice and send words the God never offered.
    if (looksSecret(label)) continue
    choices.add(label)
  }
  return [...choices]
}

// Keep the previous two-choice behaviour on protected decisions, including legacy records.
export function godChoices(
  text: string,
  raw: { answers?: unknown; options?: unknown; multi?: unknown },
  ordinary = true,
): Pick<Message, "answers" | "options" | "multi"> {
  const answers = quickAnswers(raw.answers)
  if (!answers.length) return {}
  if (answers.length <= 2 && raw.options === undefined && raw.multi !== true) return { answers }
  if (!ordinary || restrictedMetadata(raw) || unsafeQuestionText(text) || answers.some(unsafeQuestionText)) {
    return { answers: answers.slice(0, 2) }
  }
  const options = raw.options ? normalizeOptions(raw.options, answers) : []
  return {
    answers,
    ...(raw.multi === true && { multi: true }),
    ...(options.some(o => o.preview || o.sample || o.detail || o.pros || o.cons) && { options }),
  }
}
