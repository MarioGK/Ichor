import { isDeepStrictEqual as equal } from "node:util"
import type { AdminBinding } from "../admin/binding.ts"
import type { AdminResult } from "../admin-protocol.ts"
import { parseRequest, requireAdmin, validId } from "../admin/input.ts"
import { getAdmin } from "../admin/journal.ts"
import { sha } from "../auth.ts"
import { policyContext } from "../capabilities/access.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { unchangedPolicyChoices } from "../project-revision.ts"
import { automationPaused, manualOnly } from "../store.ts"
import type { Project } from "../types.ts"
import { assertEpisode } from "./episodes.ts"
import { checkEvidence } from "./evidence.ts"
import { policyIds } from "./scope.ts"
import { policyStore, reviewedRevision, validateTerms, type PolicyReservationInput } from "./store.ts"
import { bindWrite } from "./write-guard.ts"

export { observePolicy } from "./evidence.ts"
export type PolicyExecution = Omit<PolicyReservationInput, "cost">
type Grant = {
  policy: string; requestId: string; change: Change
  write: ReturnType<typeof bindWrite>
  check(c: Context, change: Change, next?: Project): void
}
const grants = new WeakMap<AdminBinding, Grant>()
export const policyGrant = (binding: AdminBinding) => grants.get(binding)
const digest = (value: unknown) => sha(JSON.stringify(value))
const requestFor = (x: PolicyExecution) => digest(["policy", x.policyId, x.revision, x.occurrenceId])
const operationFor = (c: Context, requestId: string) => digest([c.me.id, digest(requestId)])

function reviewed(c: Context, input: PolicyExecution) {
  const { policyId, revision, change, evidence } = input
  const project = c.project?.id
  requireAdmin(project && !manualOnly && !automationPaused && c.me.owner && !c.me.trying)
  const [view] = policyStore.inspect(c, policyId)
  requireAdmin(view?.status === "active" && view.revision === revision &&
    view.authorizedAt !== null && evidence.exhaustedSince >= view.authorizedAt &&
    view.expiresAt !== null && Date.now() < view.expiresAt &&
    view.review?.revision === revision && equal(view.review.terms, view.terms) &&
    equal(validateTerms(view.terms, project), view.terms) && view.terms.actions.some(x => equal(x, change)))
  assertEpisode(project, input.occurrenceId)
  checkEvidence(evidence, project, change.value, view.terms)
  return view.review
}

function outcome(c: Context, input: PolicyExecution) {
  const operationId = operationFor(c, requestFor(input))
  const record = getAdmin(c, operationId)
  const item = record?.items[0]
  if (record?.source === "policy" && record.policy === digest(input.policyId) &&
      record.requestId === digest(requestFor(input)) && record.items.length === 1 &&
      item?.id === input.change.id && item.target === input.change.target && item.after === input.change.value) {
    const phase = item.phase
    if (phase === "verified" || phase === "reversed") return { operationId, result: "verified" as const }
    if (phase === "conflicted") return { operationId, result: "conflicted" as const }
  }
  return { operationId, result: "uncertain" as const }
}

/** Run after journal recovery. Never dispatch a recovered reservation. */
export async function recoverPolicies() {
  for (const id of policyIds()) {
    try {
      const c = policyContext(id)
      for (const pending of policyStore.recover(c, id)) try {
        const receipt = outcome(c, pending)
        if (pending.operationId && pending.operationId !== receipt.operationId) continue
        if (receipt.result !== "uncertain" || pending.result === "pending")
          await policyStore.settle(c, pending.reservation, receipt)
      } catch { /* One interrupted settlement must not strand later reservations. */ }
    } catch { /* Access or storage unavailable. Keep the charge and retry on restart. */ }
  }
}

export async function executePolicy(raw: PolicyExecution): Promise<AdminResult> {
  const refused: AdminResult = { requestId: "", status: "blocked", items: [], undo: false,
    reason: "Review the policy, current limits and workspace evidence." }
  try {
    // Copy and bound all data without calling getters. Evidence must also be
    // the exact object issued by observePolicy, never a serialized assertion.
    const data = parseRequest({ requestId: "policy", changes: [{ id: "policy", value: raw }] }).changes[0]!.value as PolicyExecution
    requireAdmin(Object.keys(data).join() === "change,evidence,occurrenceId,policyId,revision" && validId(data.policyId))
    const requestId = requestFor(data)
    const change = parseRequest({ requestId, changes: [data.change] }).changes[0]!
    const input = { ...data, change, evidence: raw.evidence }
    const c = policyContext(input.policyId)
    const review = reviewed(c, input)
    const write = bindWrite(c, change)
    // Only a verified policy write or its exact Undo can advance the review.
    // The ledger still requires a new episode after sustained recovery.
    let baseline = reviewedRevision(input.policyId, review.id)
    requireAdmin(baseline !== undefined)
    const history = policyStore.inspect(c, input.policyId)[0]!.history
    const event = history.findLast(h => h.action === "review" || h.action === "settle" && h.result === "verified")
    if (event?.action === "settle") {
      const row = event.operationId && getAdmin(c, event.operationId)
      requireAdmin(row && row.source === "policy" && row.policy === digest(input.policyId))
      const item = row.items[0]
      requireAdmin(item?.result?.phase === "verified")
      baseline = item.result.revision
      if (item.reversedBy) {
        const undo = getAdmin(c, item.reversedBy)
        const reversal = undo?.items[0]
        requireAdmin(undo?.undoOf === row.operationId && reversal?.phase === "verified" &&
          reversal.result?.phase === "verified" && reversal.after === item.before)
        baseline = reversal.result.revision
      }
    }
    requireAdmin(unchangedPolicyChoices(c.project!.id, baseline, write.revision))
    write.check(c)
    const reservation = await policyStore.reserve(c, { ...input, cost: { changes: 1, usdCents: 0 } })
    const binding = Object.freeze({}) as AdminBinding
    const grant: Grant = {
      policy: input.policyId, requestId, change, write,
      check(fresh, x, next) {
        requireAdmin(equal(change, x) && fresh.me.id === c.me.id && fresh.project?.id === c.project?.id)
        requireAdmin(equal(reviewed(fresh, input), review))
        write.check(fresh, next)
        policyStore.assertCurrent(fresh, reservation)
      },
    }
    grants.set(binding, Object.freeze(grant))
    let result = { ...refused, requestId }
    try {
      grant.check(policyContext(input.policyId), change)
      const { executeReserved } = await import("../admin/execute.ts")
      result = await executeReserved(binding)
    } catch { /* Resolve solely from the durable journal below. */ }
    finally { grants.delete(binding) }
    try {
      const receipt = outcome(c, input)
      await policyStore.settle(c, reservation, receipt)
      if (receipt.result === "verified" && result.status === "verified") return result
      if (receipt.result === "conflicted" || result.status === "blocked" && !getAdmin(c, receipt.operationId))
        return { ...refused, requestId, operationId: receipt.operationId }
    } catch { /* An uncertain settlement never releases authority for a retry. */ }
    return { ...refused, requestId, operationId: operationFor(c, requestId), status: "uncertain", reason: "Check private history before retrying." }
  } catch { return refused }
}
