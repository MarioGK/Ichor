import { readMissingAsked, readRawFindings } from "./findings.ts"
import { clean, FINDINGS_MAX, list, texts } from "./kept.ts"

// A saved screenshot is an attachment. The review still needs an observation.
export function flashObservation(value: string): boolean {
  return !!value && value !== "one specific result" && !/^["'`]?\S+\.(?:png|webp|jpe?g|gif)["'`]?\.?$/i.test(value)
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
