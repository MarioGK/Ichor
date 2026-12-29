import type { Outage } from "../connection.ts"
import type { Answer } from "../live.ts"

/** Why an older quest did not load. It never says that something is gone: only an answer of Ichor can. */
export type OlderFailure = { why: string }

/** What the server says for a workspace that this person may not open (`NOT_HERE` in `src/access.ts`). */
export const NO_WORKSPACE = "There is no such workspace."

export const olderFailure = (a: Answer): OlderFailure | undefined => (a.ok ? undefined : { why: a.why })

export function failureWords(failure: OlderFailure | undefined, connected: boolean, reason: string): string {
  if (!connected) return reason
  if (failure?.why === NO_WORKSPACE) return "You may not have access to this workspace any more."
  return failure?.why || "That did not work."
}

export const outageReason = (outage?: Outage) => (outage?.offline ? "This device is offline." : "No connection to Ichor.")
