import { readMissingAsked, readRawFindings } from "./findings.ts"
import { clean, FINDINGS_MAX, list, texts } from "./kept.ts"

/** Read a single Flash observation with the same limits as a list entry. */
export function flashEvidence(raw: unknown): string[] {
  const observations = texts(typeof raw === "string" ? [raw] : raw, 20, 500)
  // Older review threads can still repeat the example from their prompt.
  return observations.filter(text => !/^one specific result[.]?$/i.test(text))
}

/** Only decide whether to request a correction. judging still validates the final answer. */
export function flashAnswered(a: Record<string, unknown>, small: boolean): boolean {
  if (small && a.small === false) return true
  if (typeof a.passed !== "boolean") return false
  const findings = [...readRawFindings(a), ...readMissingAsked(a.asked)]
  // Send concrete failures straight to repair, even if the verdict says pass.
  if (findings.some(f => f.weight === "must")) return true
  if (!a.passed && !findings.length) return false
  return flashEvidence(a.evidence).length > 0 ||
    list(a.asked, FINDINGS_MAX).some(item => !!clean(item?.saw, 1_000))
}
