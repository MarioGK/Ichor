import { policyContext } from "../capabilities/access.ts"
import { automationPaused, manualOnly, state } from "../store.ts"
import { waitUpTo } from "../wait-up-to.ts"
import { observeEpisode, policyRecoveryMs } from "./episodes.ts"
import { executePolicy, observePolicy } from "./execute.ts"
import { partyQuota } from "./quota.ts"
import { policyIds } from "./scope.ts"
import { policyStore } from "./store.ts"

let stopping = false, flight: Promise<void> | undefined
const enabled = () => !stopping && !manualOnly && !automationPaused
let wake: (() => void) | undefined

async function evaluate(id: string) {
  const c = policyContext(id), [view] = policyStore.inspect(c, id)
  if (!view || view.status !== "active" || view.authorizedAt === null || !view.expiresAt ||
    view.expiresAt <= Date.now() || !view.remaining.actions || !view.remaining.changes) return
  const { terms, revision, authorizedAt } = view
  const reading = partyQuota(terms.project, authorizedAt)
  if (!reading || policyStore.recover(c, id).length) return
  // Success on the newly selected route says nothing about the old one.
  if (!reading.exhausted && view.evidence && view.evidence.model !== reading.model) return
  const occurrenceId = await observeEpisode(terms.project, reading.model, reading.exhausted, reading.at, policyRecoveryMs(terms))
  const condition = terms.conditions.find(x => x.kind === "partyQuotaExhausted")
  if (!occurrenceId || !reading.exhausted || !condition || !enabled() || !state.ok ||
    reading !== partyQuota(terms.project) || Date.now() < (view.nextAllowedAt ?? 0) ||
    reading.at - reading.since < condition.sustainedMs) return
  for (const change of terms.actions) {
    const fallback = change.id === "setting.god.models.fallback" && change.value === "ask"
    if (typeof change.value !== "string" || !fallback && change.id !== "setting.god.models.party") continue
    const evidence = observePolicy(terms.project, fallback ? undefined : change.value)
    if (!evidence) continue
    await executePolicy({ policyId: id, revision, occurrenceId, change, evidence })
    return
  }
}

async function scan() {
  if (!enabled() || !state.ok) return
  for (const id of policyIds()) {
    if (!enabled() || !state.ok) break
    try { await evaluate(id) }
    catch { /* Lost authority or unavailable workspace. Never retry a write here. */ }
  }
}

export function policyTick(): Promise<void> {
  return flight ??= scan().finally(() => { flight = undefined })
}

export async function policyLoop(): Promise<void> {
  while (enabled()) {
    try { await policyTick() }
    catch { console.warn("Standing policies could not be read.") }
    if (enabled()) await waitUpTo(new Promise<void>(resolve => { wake = resolve }), 15_000)
  }
}

export async function stopPolicies() {
  stopping = true
  wake?.()
  await flight
}
