import { protectedQuestionText, restrictedMetadata, safeSuggestion, unsafeQuestionText } from "./answer-suggestion.ts"
import type { QuestionPart } from "./types.ts"

// Providers can annotate a label. The original string remains the answer for a direct pick.
export const RECOMMENDATION_SUFFIX = /\s*(?:\(recommended\)|\[recommended\])$/i
export const recommendationLine = /^[ \t]*(?:recommended(?: answer| option)?|recommendation)[ \t]*:[ \t]*(.+?)[ \t]*\r?$/gim

export function markedAnswer(text: string) {
  const lines = [...text.matchAll(recommendationLine)]
  if (lines.length === 1 && text.replace(recommendationLine, "").trim()) return lines[0]![1]!.trim()
}

// Never infer a recommendation from the order or a partial label.
export function recommendedChoice(part: QuestionPart) {
  if (part.recommended !== undefined) return part.choices.includes(part.recommended) ? part.recommended : undefined
  const marked = part.choices.filter(choice => RECOMMENDATION_SUFFIX.test(choice))
  return marked.length === 1 ? marked[0] : undefined
}

// Contact information and local paths are private even when they are not credentials.
function privateValue(text: string) {
  const plain = text.normalize("NFKC")
  return /@|(?:^|\s)(?:~\/|\/(?:home|users|root)\/|[a-z]:\\users\\)/i.test(plain)
    || /\b(?:private|personal (?:data|details|information)|home address|phone number|e-?mail address|date of birth|social security|passport|tax id|ssn|cpf|cnpj|telefone|endere[cç]o|data de nascimento)\b/i.test(plain)
    || /\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:\d[\s()+.-]*){9}/.test(plain)
}

export function protectedRecommendation(part: QuestionPart) {
  return restrictedMetadata(part) || [part.text, ...part.choices].some(value => protectedQuestionText(value) || privateValue(value))
}

type Context = Parameters<typeof safeSuggestion>[1]

// The suggestion in a direct reply belongs to this exact question and list of choices.
export function questionPartText(part: QuestionPart) {
  const suffix = part.multi && part.choices.length ? " (pick one or more)" : ""
  return [part.text + suffix, ...part.choices.map(label => "- " + label)].join("\n")
}

export function writtenRecommendation(raw: unknown, context: Context) {
  const result = safeSuggestion(raw, context)
  if (!result || protectedQuestionText(result.text) || privateValue(result.text) ||
    (result.why && (protectedQuestionText(result.why) || privateValue(result.why))) ||
    context.parts.some(protectedRecommendation)) return
  return result
}

/** A single question also has a separate free-text alternative. A choice part
 * in a multi-part form has no such field, so its recommendation stays a badge. */
export function editableRecommendation(part: QuestionPart, context: Context, heading?: string) {
  if (heading && (unsafeQuestionText(heading) || privateValue(heading))) return
  if (!part.choices.length) return writtenRecommendation(part.suggestion, context)
  if (context.parts.length !== 1) return
  const marked = recommendedChoice(part)
  if (!marked) return
  const text = marked.replace(RECOMMENDATION_SUFFIX, "").trim()
  // A stripped label must not turn into a different option.
  if (text !== marked && part.choices.includes(text)) return
  return writtenRecommendation({ text }, { ...context, parts: [part, { text: part.text, choices: [] }] })
}
