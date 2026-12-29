import { rentalIdentity } from "../failed-repair-backup.ts"
import type { Wait } from "../models.ts"
import { isTechnicalHold, protectedRepair, REPAIR_READ, REPAIR_RETIREMENT } from "../recovery-hold.ts"
import { get } from "../store.ts"
import type { Project } from "../types.ts"
import { inspectRepairRecords } from "./failed-repair.ts"
import type { Kept, KeptTask } from "./kept.ts"

// Stored failure strings are not a general-purpose channel to the quest.
const evidenceReasons = new Set([
  "The failed repair history or clean checkout could not be verified.",
  "All three reads of the failed repair evidence were interrupted.",
  "The original worker's evidence read window closed.",
  "The failed repair observation or original worker changed.",
  "Ordinary backup did not finish safely.",
  "The final checkout evidence was unavailable before sleep.",
  "The original worker could not confirm the final checkout before sleep.",
  "The worker connection was lost while checking the saved repair.",
  "The terminal history, clean checkout or saved repair revision could not be verified.",
  "Sleep of the original rental is unconfirmed.",
  "Removal of the original sleeping rental is unconfirmed.",
])

/** Waits for machine evidence, so it is never the owner's to answer. */
export const protectedWait = (q: Kept, t: KeptTask, reason: string): Wait => ({
  cause: "git", wait: protectedRepair(reason) ? reason : `Q${q.n} task ${t.n} repair protected. ${reason}`,
})

/** A stopped recovery: missing evidence stays technical, everything else is for the owner to review. */
export const reviewWait = (q: Kept, t: KeptTask, reason: string): Wait =>
  isTechnicalHold(reason) ? protectedWait(q, t, reason) : { wait: reason, cause: "owner", owner: true }

export const REFS_CHANGED = "A repair, parked or joined remote ref is missing or changed."

export function failedRepairWait(p: Project, q: Kept, t: KeptTask, held?: Wait): Wait | undefined {
  const r = t.run, f = t.failedRepair, e = t.repairEvidence
  if (t.state !== "waiting" || t.workerStart || !r?.ended || !t.parked || t.role !== "repair" ||
      (!f && !e && (!t.together || t.sleepCopy || t.parked.unsentRepair || t.parked.verifyTerminal ||
        !/^a37-[a-f0-9]{6}$/.test(r.server) || get("server", r.server) ||
        !q.events?.some(x => x.n === t.n && (x.what === "begun" || x.what === "again"))))) return
  if (q.questions?.some(x => x.state === "open") || q.help?.mustAsk || q.help?.pending)
    return { wait: "Resolve the pending question or approval before resuming this repair." }
  const review = (reason: string) => protectedWait(q, t, reason)
  if (held?.owner) return review(held.wait)
  if (held) return held
  const rec = t.providerRecovery
  if (rec && (rec.thread !== r.thread || rec.started !== r.started || rec.server !== r.server || rec.branch !== r.branch))
    return review("A different worker recovery owns this attempt.")
  if (rec?.stop) return review("The previous worker stop was denied or unconfirmed.")
  // A reserved pickup may be in provider backoff. The provider moves
  // blocked claims back to checking before revalidating their fingerprint.
  if (rec?.phase === "blocked" && rec.token && f && !e?.reason) {
    if (rec.why.startsWith(REFS_CHANGED)) return review(REFS_CHANGED)
    if ((rec.retryAt ?? 0) > Date.now()) return { wait: REPAIR_READ, cause: "git" }
    if (rec.saved && rec.saved === f.saved && rec.runId === f.runId) return
  }
  const result = inspectRepairRecords(p, q, t)
  if (typeof result !== "function" && result.state === "blocked") {
    const reason = result.why
    const server = get("server", r.server)
    if (f && !f.removed && server?.rented && rentalIdentity(server) === f.rental &&
        (reason === "Removal of the original rental after a clean final checkout is unconfirmed." ||
         reason === "Sleep of the original rental is unconfirmed." ||
         reason === "Removal of the original sleeping rental is unconfirmed."))
      return { wait: REPAIR_RETIREMENT, cause: "git" }
    if (reason === e?.reason && !evidenceReasons.has(reason))
      return review("The saved repair evidence could not be verified.")
    return review(reason)
  }
}
