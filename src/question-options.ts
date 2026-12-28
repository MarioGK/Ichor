import { restrictedMetadata, unsafeQuestionText } from "./answer-suggestion.ts"

export type QuestionOption = { label: string; detail?: string; preview?: string; pros?: string; cons?: string }

const colour = /^#[0-9a-f]{6}$/i

// Only canonical labels determine the order and the reply. Ambiguous matches get no decoration.
export function normalizeOptions(raw: unknown, labels: string[]): QuestionOption[] {
  const byLabel = new Map<string, Record<string, unknown> | undefined>()
  const ambiguous = new Set<string>()
  for (const label of labels) {
    if (byLabel.has(label)) ambiguous.add(label)
    byLabel.set(label, undefined)
  }
  if (Array.isArray(raw)) for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    const label = entry.label
    if (typeof label !== "string" || !byLabel.has(label)) continue
    if (byLabel.get(label)) ambiguous.add(label)
    byLabel.set(label, entry)
  }
  return labels.map(label => {
    const entry = byLabel.get(label)
    const option: QuestionOption = { label }
    if (!entry || ambiguous.has(label) || restrictedMetadata(entry)) return option
    if (typeof entry.preview === "string" && colour.test(entry.preview)) option.preview = entry.preview
    for (const field of ["detail", "pros", "cons"] as const) {
      const value = entry[field]
      if (typeof value !== "string" || value.length > 360 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|(?:javascript|data|https?):|<\/?(?!b>|i>|em>|strong>|code>|br>|p>)[a-z]/i.test(value)
        || unsafeQuestionText(value)) continue
      option[field] = value.trim()
    }
    return option
  })
}

export function questionLayout(options: QuestionOption[]): "gallery" | "comparison" | "list" {
  if (options.length < 2) return "list"
  if (options.every(o => o.preview && colour.test(o.preview)) &&
      new Set(options.map(o => o.preview?.toLowerCase())).size > 1) return "gallery"
  if (options.every(o => o.pros?.trim() && o.cons?.trim() && o.pros.trim() !== o.cons.trim()) &&
      new Set(options.map(o => JSON.stringify([o.pros, o.cons]))).size > 1) return "comparison"
  return "list"
}
