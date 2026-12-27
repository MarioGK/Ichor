import { readMissingAsked, readRawFindings } from "./findings.ts"
import { clean, FINDINGS_MAX, list, texts } from "./kept.ts"

// A saved screenshot is an attachment. The review still needs an observation.
export function flashObservation(value: string): boolean {
  // Ignore link labels too. A caption such as "phone after" describes the attachment.
  const remaining = value
    .replace(/^\s*\d+[.)]\s+/gm, " ")
    .replace(/(["'`])[^`"'\n]+\.(?:png|webp|jpe?g|gif)\1/gi, " ")
    .replace(/!?\[[^\]\n]*\]\([^\n)]*\.(?:png|webp|jpe?g|gif)\b[^\n)]*\)/gi, " ")
    .replace(/[^\s,;()[\]]+\.(?:png|webp|jpe?g|gif)\b(?:[?#]\S*)?/gi, " ")
    .replace(/(?:[\w.-]+\/)+[\w.-]+\.\w+(?::\d+)?/g, " ")
    .replace(/\b(?:n\s*\/\s*a|not applicable|one specific result)\b/gi, " ")
    .replace(/\b(?:screenshots?|shots?|before|after|and|phone|desktop)\b/gi, " ")
  return /[\p{L}\p{N}]/u.test(remaining)
}

/** Only decide whether to request a correction. judging still validates the final answer. */
export function flashAnswered(a: Record<string, unknown>, small: boolean): boolean {
  if (small && a.small === false) return true
  if (typeof a.passed !== "boolean") return false
  const findings = [...readRawFindings(a), ...readMissingAsked(a.asked)]
  // Send concrete failures straight to repair, even if the verdict says pass.
  if (findings.some(f => f.weight === "must")) return true
  if (!a.passed && !findings.length) return false
  return texts(a.evidence, 20, 500).some(flashObservation) ||
    list(a.asked, FINDINGS_MAX).some(item => flashObservation(clean(item?.saw, 1_000)))
}
