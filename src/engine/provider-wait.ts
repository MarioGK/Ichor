import type { ProviderSignal } from "../provider-signal.ts"
import type { KeptTask } from "./kept.ts"

type Retry = ProviderSignal & { failureClass?: "usage_limit"; retryDelayMs?: number; maxAttempts?: number | null }
type Recovery = NonNullable<KeptTask["providerRecovery"]>

export function providerWait(signal: Retry) {
  const delay = signal.retryDelayMs
  const ms = delay && Number.isSafeInteger(delay) && delay > 0 ? delay : undefined
  const at = signal.retryAt ?? (ms && signal.at + ms)
  const retryAt = at && at > signal.at && Number.isFinite(new Date(at).getTime()) ? at : undefined
  const reason = signal.failureClass === "usage_limit" ? "Provider quota (usage_limit)" :
    signal.reason || (signal.kind === "quota" ? "Waiting for the provider quota to reset" : "Provider retry")
  const parts = [signal.kind === "stalled" ? `${reason} repeated ${signal.repeats ?? 2} times without progress.` : reason + "."]
  if (ms) parts.push(ms % 60_000 ? `Retry delay: ${ms / 1000} seconds.` : `Retry delay: ${ms / 60_000} minutes.`)
  if (signal.maxAttempts === null) parts.push("No provider retry limit.")
  else if (signal.maxAttempts && Number.isSafeInteger(signal.maxAttempts) && signal.maxAttempts > 0)
    parts.push(`Provider retry limit: ${signal.maxAttempts}.`)
  if (retryAt) parts.push(`Retry at ${new Date(retryAt).toISOString()}.`)
  return { why: parts.join(" "), retryAt }
}

export function blockedWait(claim: Recovery, detail: string) {
  if (claim.stop === "denied") {
    if (claim.why.includes("runtime_mode_escalation_denied")) return claim.why
    if (detail.includes("runtime_mode_escalation_denied")) return [claim.providerWhy, detail].filter(Boolean).join(" ")
  }
  const stop = claim.stop === "denied" ? "Interruption denied (runtime_mode_escalation_denied)." :
    claim.stop === "unconfirmed" ? "Interruption unconfirmed." : ""
  return [claim.providerWhy, stop, detail].filter(Boolean).join(" ")
}

// Older quota records used retryAt for the reset. A stalled provider's next
// retry is informational and must never postpone the ownership inspection.
export function quotaDeadline(r: Recovery | undefined) {
  if (r?.phase === "waiting" && r.why && !r.stop) return r.providerRetryAt ?? r.retryAt
}
