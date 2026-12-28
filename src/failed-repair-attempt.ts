import type { KeptTask } from "./engine/kept.ts"

// Dependency resume changes starts and tries, not the submitted repair.
// Keep charges even if evidence is incomplete. Only ownership can authenticate
// the receipt, its ordered turns and the saved checkout.
export function carriesRepairBudget(t: KeptTask): boolean {
  const r = t.run, parked = t.parked
  return t.role === "repair" && !!t.failedRepair?.resume && !!r?.ended && !!r.thread &&
    Number.isSafeInteger(r.seenCount) && (r.seenCount ?? 0) > 0 &&
    parked?.thread === r.thread && !parked.verifyTerminal && !parked.unsentRepair
}

export function pickupBudgetSpent(t: KeptTask, key: string, count: number): boolean {
  const claim = t.providerRecovery as (KeptTask["providerRecovery"] & { failedRepair?: string }) | undefined
  const prior = claim?.attempts ?? 0
  if (![count, prior].every(n => Number.isSafeInteger(n) && n >= 0)) return true
  if (count + prior < 3) return false
  if (count + prior > 3 || claim?.phase !== "waiting" || !claim.token) return true
  if (!count) return false
  // An old-key charge predates the reservation. A failed pickup or negative
  // lookup writes the current key, consuming the slot even across restart.
  return !(prior > 0 && t.workerRepairs?.key !== key && carriesRepairBudget(t) &&
    claim.failedRepair && claim.saved && claim.runId && claim.saved === t.failedRepair?.saved && claim.runId === t.failedRepair?.runId &&
    claim.server === t.run?.server && claim.branch === t.run?.branch &&
    claim.thread === t.run?.thread && claim.started === t.run?.started && !claim.stop)
}
