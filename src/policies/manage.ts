import type { AdminResult } from "../admin-protocol.ts"
import { adminOrigin, resolveAdmin, type AdminBinding } from "../admin/binding.ts"
import { undoAdmin } from "../admin/execute.ts"
import { copyAdminInput, requireAdmin, validId } from "../admin/input.ts"
import { getAdmin } from "../admin/journal.ts"
import { authorized } from "../capabilities/access.ts"
import { registry } from "../capabilities/registry.ts"
import type { Context } from "../capabilities/types.ts"
import { allowedFor } from "../models.ts"
import type { PolicyCommand, PolicyReply, PolicyTerms } from "../policy-protocol.ts"
import { automationPaused } from "../store.ts"
import { policyStore, validateTerms } from "./store.ts"

const reviews = new WeakMap<AdminBinding, Map<string, string>>()
const controls = new Map(registry.map(e => [e.id, e]))

function scope(binding: AdminBinding, command: PolicyCommand) {
  const c = resolveAdmin(binding)
  const { source, origin } = adminOrigin(binding)
  const entry = controls.get("control.policy." + command.action)
  requireAdmin(!automationPaused && c.audience === "private" && c.me.owner && origin && origin === c.device &&
    c.project && !c.project.archived && command.project === c.project.id &&
    entry && !entry.policyEligible && authorized(c, entry, command.project, "inspect"))
  requireAdmin(source === "human" || source === "god" && (command.action === "inspect" || command.action === "draft"))
  return c
}

function terms(c: Context, input: PolicyTerms) {
  const t = validateTerms(input, c.project!.id)
  for (const change of t.actions) {
    const entry = controls.get(change.id)
    requireAdmin(entry?.policyEligible && authorized(c, entry, change.target, "change") &&
      entry.adapter.validate(c, change).ok && typeof change.value === "string" &&
      (change.id === "setting.god.models.fallback" ? change.value === "ask" :
        change.id === "setting.god.models.party" && allowedFor(c.project!, "party").includes(change.value)))
  }
}

type Undo = Extract<PolicyCommand, { action: "undo" }>
function recorded(c: Context, command: Undo) {
  const view = policyStore.inspect(c, command.id)[0]
  requireAdmin(view && view.revision === command.revision && view.history.some(h =>
    h.action === "settle" && h.result === "verified" && h.operationId === command.operationId))
  const row = getAdmin(c, command.operationId)
  requireAdmin(row?.source === "policy" && row.workspace === command.project && row.actor === c.me.id)
}

export function managePolicy(binding: AdminBinding, command: PolicyCommand): Promise<PolicyReply> {
  return dispatchPolicy(binding, command)
}

/** A page can receive the normal private confirmation sheet alongside the typed reply. */
export async function dispatchPolicy(binding: AdminBinding, input: PolicyCommand,
  receipt?: (result: AdminResult, stillCurrent: () => void) => void): Promise<PolicyReply> {
  try {
    const command = copyAdminInput(input) as PolicyCommand
    requireAdmin(command && typeof command.action === "string" && validId(command.requestId) &&
      validId(command.project) && Buffer.byteLength(JSON.stringify(command)) <= 65536)
    const c = scope(binding, command)
    const keys = ["action", "project", "requestId"]
    if (command.action !== "inspect" && command.action !== "draft") {
      requireAdmin(validId(command.id) && Number.isSafeInteger(command.revision) && command.revision > 0)
      keys.push("id", "revision")
    }
    function exact(...extra: string[]) {
      const fields = [...keys, ...extra]
      requireAdmin(Object.keys(command).length === fields.length && fields.every(k => Object.hasOwn(command, k)))
    }
    switch (command.action) {
      case "inspect":
        if (command.id !== undefined) { requireAdmin(validId(command.id)); keys.push("id") }
        exact()
        return { ok: true, views: policyStore.inspect(c, command.id) }
      case "draft":
        exact("terms")
        terms(c, command.terms)
        await policyStore.draft(c, command)
        break
      case "edit":
        exact("terms")
        terms(c, command.terms)
        await policyStore.edit(c, command)
        break
      case "review": {
        exact()
        terms(c, policyStore.inspect(c, command.id)[0]!.terms)
        const view = await policyStore.review(c, command)
        requireAdmin(view.status === "reviewed" && view.review && view.revision === command.revision)
        scope(binding, command)
        const seen = reviews.get(binding) ?? new Map<string, string>()
        seen.set(command.id, view.review.id)
        reviews.set(binding, seen)
        break
      }
      case "authorize": {
        exact("reviewId")
        const view = policyStore.inspect(c, command.id)[0]
        requireAdmin(validId(command.reviewId) && reviews.get(binding)?.get(command.id) === command.reviewId &&
          view?.review?.id === command.reviewId && view.revision === command.revision)
        terms(c, view.terms)
        reviews.get(binding)!.delete(command.id)
        await policyStore.authorize(c, command)
        break
      }
      case "pause":
        exact()
        await policyStore.pause(c, command)
        break
      case "revoke":
        exact()
        await policyStore.revoke(c, command)
        break
      case "undo": {
        exact("operationId")
        requireAdmin(validId(command.operationId))
        recorded(c, command)
        const result = await undoAdmin(binding, command.operationId)
        const fresh = scope(binding, command)
        receipt?.(result, () => recorded(scope(binding, command), command))
        const views = policyStore.inspect(fresh)
        return result.status === "verified" ? { ok: true, views, result: result.status }
          : { ok: false, views, refusal: result.reason }
      }
      default: throw Error()
    }
    return { ok: true, views: policyStore.inspect(scope(binding, command)) }
  } catch {
    return { ok: false, views: [], refusal: "Check your access, workspace and latest policy terms in Settings." }
  }
}
