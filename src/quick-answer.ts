import { protectedQuestionText, restrictedMetadata } from "./answer-suggestion.ts"
import { normalizeOptions } from "./question-options.ts"
import type { Message } from "./types.ts"
import { looksSecret } from "./secret.ts"

// The God supplies standalone choices. A bare answer anywhere sends the whole question to chat.
const bare = new Set(["yes", "no", "ok", "sim", "não"])

/** Maximum characters on an in-app choice button (matches Plan First). OS push buttons keep a tighter 30-char cap. */
export const MAX_ANSWER_LABEL = 100
export const MAX_PUSH_ANSWER_LABEL = 30

function labelOf(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    // Do not confuse written-question suggestion objects ({ text, why }) with option labels.
    if (typeof obj.label === "string") return obj.label
  }
  return undefined
}

export function quickAnswers(raw: unknown, maxLen = MAX_ANSWER_LABEL): string[] {
  if (!Array.isArray(raw)) return []
  const choices = new Set<string>()
  for (const answer of raw) {
    const rawLabel = labelOf(answer)
    if (typeof rawLabel !== "string") continue
    const label = rawLabel.trim()
    // Fold only for comparison. Keep the God's wording and spacing on the button.
    const folded = label.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Cf}\p{Default_Ignorable_Code_Point}\s]/gu, "")
    if (bare.has(folded)) return []
    if (!folded || label.length > maxLen || /[\x00-\x1f\x7f]/.test(label)) continue
    // wish() would mask this choice and send words the God never offered.
    if (looksSecret(label)) continue
    choices.add(label)
  }
  return [...choices]
}

/** The words with every choice that got no button, so that none is lost in silence. A plain yes or no needs no list. */
export function withLostChoices(text: string, raw: { answers?: unknown; options?: unknown }, shown: readonly string[] = []): string {
  const source = Array.isArray(raw.answers) && raw.answers.length ? raw.answers : raw.options
  if (!Array.isArray(source)) return text
  const labels = [...new Set(source.flatMap(x => labelOf(x)?.replace(/\s+/g, " ").trim() || []))]
    .filter(label => label.length <= 1_000 && !looksSecret(label))
  const lost = labels.filter(label => !shown.includes(label) && !text.includes(label))
  if (labels.length < 2 || !lost.length || labels.every(label => bare.has(label.toLowerCase().replace(/\p{P}/gu, "")))) return text
  return `${text}\n\n${labels.map(label => `- ${label}`).join("\n")}`
}

// Keep the previous two-choice behaviour on protected decisions, including legacy records.
export function godChoices(
  text: string,
  raw: { answers?: unknown; options?: unknown; multi?: unknown },
  ordinary = true,
): Pick<Message, "answers" | "options" | "multi"> {
  const hasRawAnswers = Array.isArray(raw.answers) && raw.answers.length > 0
  // Models sometimes supply structured choices in `options` without duplicating every label in `answers`,
  // or put option objects directly in `answers`. Never override an explicitly rejected `answers` list (e.g. bare yes/no).
  const answers = hasRawAnswers ? quickAnswers(raw.answers) : quickAnswers(raw.options)
  if (!answers.length) return {}
  const optionSource = Array.isArray(raw.options)
    ? raw.options
    : Array.isArray(raw.answers) && raw.answers.some(a => a && typeof a === "object" && !Array.isArray(a) && typeof (a as { label?: unknown }).label === "string")
      ? raw.answers
      : undefined
  if (answers.length <= 2 && optionSource === undefined && raw.multi !== true) return { answers }
  if (!ordinary || restrictedMetadata(raw) || protectedQuestionText(text) || answers.some(protectedQuestionText)) {
    return { answers: answers.slice(0, 2) }
  }
  const options = optionSource ? normalizeOptions(optionSource, answers) : []
  return {
    answers,
    ...(raw.multi === true && { multi: true }),
    ...(options.some(o => o.preview || o.sample || o.image || o.detail || o.pros || o.cons) && { options }),
  }
}
