import { isDeepStrictEqual as equal } from "node:util"
import type { AdminBinding } from "../admin/binding.ts"
import type { AdminResult } from "../admin-protocol.ts"
import { parseRequest, requireAdmin, validId } from "../admin/input.ts"
import { getAdmin } from "../admin/journal.ts"
import { sha } from "../auth.ts"
import { policyContext } from "../capabilities/access.ts"
import { preview } from "../capabilities/preview.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { workspaceOverlay } from "../capabilities/workspace.ts"
import { allowedFor } from "../models.ts"
import { automationPaused, get, manualOnly } from "../store.ts"
import type { Project } from "../types.ts"
import { checkEvidence } from "./evidence.ts"
import { policyIds } from "./scope.ts"
import { policyStore, type PolicyReservationInput } from "./store.ts"

export { observePolicy } from "./evidence.ts"
export type PolicyExecution = Omit<PolicyReservationInput, "cost">
type Grant = {
  policy: string; requestId: string; change: Change
  check(c: Context, change: Change, next?: Project): void
}
const grants = new WeakMap<AdminBinding, Grant>()
export const policyGrant = (binding: AdminBinding) => grants.get(binding)
const digest = (value: unknown) => sha(JSON.stringify(value))
const requestFor = (x: PolicyExecution) => digest(["policy", x.policyId, x.revision, x.occurrenceId])
const operationFor = (c: Context, requestId: string) => digest([c.me.id, digest(requestId)])

function eligible(c: Context, input: PolicyExecution, next?: Project) {
  const { policyId, revision, change, evidence } = input
  const p = c.project && get("project", c.project.id)
  requireAdmin(!manualOnly && !automationPaused && p && !p.archived && c.me.owner &&
    change.id === "setting.god.models.party" && typeof change.value === "string" &&
    (change.target === undefined || change.target === p.id))
  const [view] = policyStore.inspect(c, policyId)
  requireAdmin(view?.status === "active" && view.revision === revision &&
    view.authorizedAt !== null && evidence.observedAt >= view.authorizedAt &&
    view.review && equal(view.review.terms, view.terms) && view.terms.actions.some(x => equal(x, change)))
  checkEvidence(evidence, p.id, change.value, view.terms)
  const projection = preview(c, [change])
  requireAdmin(projection.eligible && !projection.effects.length)
  const expected = { ...p, archived: p.archived, models: { ...p.models, party: change.value } }
  const draft = workspaceOverlay({ ...c, project: p }, change).project
  // The primary is implicitly allowed. Dropping the old primary would also
  // narrow Teach routing, even with an unchanged saved alternatives array.
  requireAdmin(equal(draft, expected) && (!next || equal(next, expected)) &&
    equal(new Set(allowedFor(p, "party")), new Set(allowedFor(expected, "party"))))
}

function outcome(c: Context, input: PolicyExecution) {
  const operationId = operationFor(c, requestFor(input))
  const record = getAdmin(c, operationId)
  if (record?.source === "policy" && record.policy === digest(input.policyId)) {
    const phase = record.items[0]?.phase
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
      for (const pending of policyStore.recover(c, id)) {
        const receipt = outcome(c, pending)
        if (receipt.result !== "uncertain" || pending.result === "pending")
          await policyStore.settle(c, pending.reservation, receipt)
      }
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
    eligible(c, input)
    const reservation = await policyStore.reserve(c, { ...input, cost: { changes: 1, usdCents: 0 } })
    const binding = Object.freeze({}) as AdminBinding
    const grant: Grant = {
      policy: input.policyId, requestId, change,
      check(fresh, x, next) {
        requireAdmin(equal(change, x) && fresh.me.id === c.me.id && fresh.project?.id === c.project?.id)
        eligible(fresh, input, next)
        policyStore.assertCurrent(fresh, reservation)
      },
    }
    grants.set(binding, Object.freeze(grant))
    let result = refused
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
      if (receipt.result === "conflicted" || result.status === "blocked" && !getAdmin(c, receipt.operationId)) return refused
    } catch { /* An uncertain settlement never releases authority for a retry. */ }
    return { ...refused, requestId, status: "uncertain", reason: "Check private history before retrying." }
  } catch { return refused }
}
