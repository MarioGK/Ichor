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

export function pickupBudgetSpent(t: KeptTask, _key: string, count: number): boolean {
  const claim = t.providerRecovery
  const prior = claim?.attempts ?? 0
  if (![count, prior].every(n => Number.isSafeInteger(n) && n >= 0)) return true
  // Carried pickup charges spend the same budget even when resume changes the key.
  // Only a provider-only reservation can still use its pending third dispatch.
  return count + prior >= 3 && (count > 0 || prior > 3 || claim?.phase !== "waiting" || !claim.token)
}
