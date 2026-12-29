import { readGone, readMissingAsked, readRawFindings } from "./findings.ts"
import type { Finding } from "../types.ts"
import { clean, FINDINGS_MAX, list, texts } from "./kept.ts"

/** Distinguish missing proof from a real failure described after it, such as "the page returned 500". */
const GAP = /^(?:i\s+)?(?:(?:could not|couldn't|cannot|can't|unable to|did not|didn't|have not|haven't|had not|hadn't|not|was not|wasn't)\s+(?:(?:yet|be|been)\s+)*(?:verify|verified|test(?:ed)?|check(?:ed)?|inspect(?:ed)?|review(?:ed)?|confirm(?:ed)?)\b|(?:no (?:test )?evidence|pending (?:verification|testing|review)|unverified)\b)/i
const PASSIVE_GAP = /\b(?:(?:was|were|is|are|has|have|had)(?: not|n't)(?: yet)?(?: (?:been|being))? (?:verified|tested|checked|inspected|reviewed|confirmed)|(?:still )?(?:needs?|requires?|pending) (?:verification|testing|review)|(?:remains?|is|are) (?:untested|unverified))\b/i
const OBSERVED = /\b(?:returns?|returned|shows?|shown|showed|fails?|failed|errors?|crash\w*|lost|loses|missing|broken|expired|timed out)\b|[;:,]\s*.+\b(?:is|are|was|were|has|had|got|HTTP \d{3})\b/i

function missingEvidence(value: string) {
  const s = value.trim().replace(/[’]/g, "'").replace(/\s+/g, " ")
  const gap = GAP.exec(s) ?? PASSIVE_GAP.exec(s)
  return !!gap && !OBSERVED.test(s.slice(gap.index + gap[0].length))
}

// A saved screenshot is an attachment. The review still needs an observation.
export function flashObservation(value: string): boolean {
  if (missingEvidence(value)) return false
  // Ignore link labels too. A caption such as "phone after" describes the attachment.
  const remaining = value
    .replace(/^\s*\d+[.)]\s+/gm, " ")
    .replace(/(["'`])[^`"'\n]+\.(?:png|webp|jpe?g|gif)\1/gi, " ")
    .replace(/!?\[[^\]\n]*\]\([^\n)]*\.(?:png|webp|jpe?g|gif)\b[^\n)]*\)/gi, " ")
    .replace(/[^\s,;()[\]]+\.(?:png|webp|jpe?g|gif)\b(?:[?#]\S*)?/gi, " ")
    .replace(/(?:[\w.-]+\/)+[\w.-]+\.\w+(?::\d+)?/g, " ")
    .replace(/\b(?:n\s*\/\s*a|not applicable|one specific result)\b/gi, " ")
    .replace(/\b(?:affected )?path and observed failure\b/gi, " ")
    .replace(/\b(?:screenshots?|shots?|before|after|and|phone|desktop)\b/gi, " ")
  // A proof reference needs its result. Keep "[P1] passed" but reject either half alone.
  const words = remaining.match(/[\p{L}\p{N}]+/gu) ?? []
  const result = words.filter(word => !/^P\d+$/i.test(word)).join(" ")
  if (!result || /^(?:unverified|not (?:proven|verified))$/i.test(result)) return false
  return !/^(?:ok|pass(?:ed)?|fail(?:ed)?)$/i.test(words.join(" "))
}

/** Read a single Flash observation with the same limits as a list entry. */
export function flashEvidence(raw: unknown): string[] {
  const observations = texts(typeof raw === "string" ? [raw] : raw, 20, 500)
  // Older review threads can still repeat the example from their prompt.
  return observations.filter(text => !/^one specific result[.]?$/i.test(text))
}

/** A malformed wish or copied example needs correction. Keep real blockers from mixed replies. */
export function flashFindings(a: { findings?: unknown; problems?: unknown; asked?: unknown }) {
  const wishes = list(a.asked, FINDINGS_MAX)
  const explicit = wishes.filter(item => typeof item?.there === "boolean")
  const raw = [...readRawFindings(a), ...readMissingAsked(explicit)]
  const findings = raw.filter(f => f.weight !== "must" || flashObservation((f.asked?.saw ?? f.text).slice(0, 1_000)))
  const incomplete = explicit.length !== wishes.length || findings.length !== raw.length
  if (incomplete && !findings.some(f => f.weight === "must")) return
  return findings
}

/** Earlier blockers that a pass says nothing about. Silence must not close a fault that somebody observed. */
export function unansweredBlockers(a: { gone?: unknown; asked?: unknown }, open: readonly Finding[]): Finding[] {
  const gone = readGone(a.gone), wishes = list(a.asked, FINDINGS_MAX)
  return open.filter(f => !gone.has(f.n) && !f.wishes?.some(n =>
    wishes.some(w => w?.of === n && w.there === true && flashObservation(clean(w.saw, 1_000)))))
}

/** Only decide whether to request a correction. judging still validates the final answer. */
export function flashAnswered(a: Record<string, unknown>, small: boolean, open: readonly Finding[] = []): boolean {
  if (small && a.small === false) return true
  if (typeof a.passed !== "boolean") return false
  const findings = flashFindings(a)
  if (!findings) return false
  // Send concrete failures straight to repair, even if the verdict says pass.
  if (findings.some(f => f.weight === "must")) return true
  if (!a.passed && !findings.length) return false
  if (unansweredBlockers(a, open).length) return false
  return flashEvidence(a.evidence).some(flashObservation) ||
    list(a.asked, FINDINGS_MAX).some(item => flashObservation(clean(item?.saw, 1_000)))
}
