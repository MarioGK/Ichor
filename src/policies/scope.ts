import { isOwnerEmail } from "../auth.ts"
import { requireAdmin, validId } from "../admin/input.ts"
import { privateTable } from "../private-store.ts"
import { get } from "../store.ts"

// The immutable draft identifies the ledger's owner. The store independently
// checks every event against this scope, including review and authorization.
type Root = { actor: string; project: string; id: string; slot: number; kind: string }
const roots = privateTable<Root>("policy_events")
export function policyIds() {
  return roots.all().filter(r => r.slot === 0 && r.kind === "decision").map(r => r.id)
}
export function policyScope(id: string) {
  requireAdmin(validId(id))
  const root = roots.get(id + ".0")
  requireAdmin(root && root.id === id && root.slot === 0 && root.kind === "decision")
  const account = get("user", root.actor), project = get("project", root.project)
  requireAdmin(account?.role === "owner" && account.id !== "ichor-try" &&
    account.id !== "owner" && isOwnerEmail(account.email) && project && !project.archived)
  return { project: project.id, me: { id: account.id, owner: true, session: "policy-" + id } }
}
