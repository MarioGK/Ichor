/** Pure plain-language summaries for missing, unrun, and unlinked proof checks. */
import { failedProof, hasEvidence, type Row } from "../../../proven.ts"
import type { Proof } from "../../../types.ts"

export type MissingProofKind =
  | "optional-unrunnable"
  | "optional-timeout"
  | "optional-unrun"
  | "timeout"
  | "unrunnable"
  | "unrun"
  | "picture"
  | "page-unopened"
  | "unrecorded"

const OPTIONAL_RE = /\boptional\b/i
const UNRUNNABLE_RE = /\b(?:not runnable|cannot run|can't run|could not run|couldn't run|unable to run|unavailable|unsupported|no browser|not available)\b/i
const TIMEOUT_RE = /\btimed? ?out\b|\btimeout\b/i
const SKIPPED_RE = /\bskipped\b/i

/**
 * Classifies one non-failing proof without evidence strictly from its recorded state and reason.
 * Never inspects planned `what.why` and never invents "optional" when `p.why` does not say so.
 */
export function missingProofKind(p: Proof, historical: boolean): MissingProofKind {
  if (historical && (p.state === "waits" || p.state === "runs")) return "unrun"
  if (p.what.picture && !p.shot) return "picture"
  const why = p.why ?? ""
  const optional = OPTIONAL_RE.test(why)
  const unrunnable = UNRUNNABLE_RE.test(why)
  const timeout = TIMEOUT_RE.test(why)
  const skipped = SKIPPED_RE.test(why)
  if (optional && unrunnable) return "optional-unrunnable"
  if (optional && timeout) return "optional-timeout"
  if (optional || (optional && skipped)) return "optional-unrun"
  if (timeout) return "timeout"
  if (unrunnable) return "unrunnable"
  if (skipped) return "unrun"
  if (p.what.page && typeof p.status !== "number") return "page-unopened"
  return "unrecorded"
}

export function summarizeMissingProofs(
  list: readonly Proof[],
  historical: boolean,
  opts?: { extra?: boolean },
): string {
  const n = list.length
  if (!n) return ""
  const extra = !!opts?.extra
  const cats = list.map(p => missingProofKind(p, historical))
  const one = n === 1
  const prefix = extra ? "extra " : ""
  if (new Set(cats).size === 1) {
    switch (cats[0]!) {
      case "optional-unrunnable":
        return one ? "1 optional check couldn't run" : `${n} optional checks couldn't run`
      case "optional-timeout":
        return one ? "1 optional check timed out" : `${n} optional checks timed out`
      case "optional-unrun":
        return one ? "1 optional check not run" : `${n} optional checks not run`
      case "timeout":
        return one ? `1 ${prefix}check timed out` : `${n} ${prefix}checks timed out`
      case "unrunnable":
        return one ? `1 ${prefix}check couldn't run` : `${n} ${prefix}checks couldn't run`
      case "unrun":
        return one ? `1 ${prefix}check not run` : `${n} ${prefix}checks not run`
      case "picture":
        return one ? `1 ${prefix}picture missing` : `${n} ${prefix}pictures missing`
      case "page-unopened":
        return one ? `1 ${prefix}page not opened` : `${n} ${prefix}pages not opened`
      case "unrecorded":
        return one ? `1 ${prefix}check not recorded` : `${n} ${prefix}checks not recorded`
    }
  }
  if (cats.every(c => c.startsWith("optional-"))) return `${n} optional checks not run`
  if (cats.every(c => c !== "unrecorded")) return `${n} ${prefix}checks not run`
  return `${n} ${prefix}checks not recorded`
}

/** Splits unlinked checks in `q.proofs` that are not part of any wish/task proof row. */
export function extraProofStatus(
  rows: readonly Row[],
  qProofs: readonly Proof[] | undefined,
  historical: boolean,
) {
  const linkedIds = new Set(rows.flatMap(r => r.proofs.map(p => p.id)))
  const extras = [...new Map((qProofs ?? []).filter(p => !linkedIds.has(p.id)).map(p => [p.id, p])).values()]
  const failed = extras.filter(failedProof)
  const pending = historical ? [] : extras.filter(p => !failedProof(p) && (p.state === "waits" || p.state === "runs"))
  const missing = extras.filter(p => !failedProof(p) && !hasEvidence(p) && (historical || (p.state !== "waits" && p.state !== "runs")))
  return {
    failed,
    pending,
    missing,
    summary: summarizeMissingProofs(missing, historical, { extra: true }),
  }
}
