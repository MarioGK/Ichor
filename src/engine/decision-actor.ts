import { projectRole } from "../access.ts"
import type { DecisionActor } from "../quest-decision.ts"
import { hide } from "../secret.ts"
import { get } from "../store.ts"

/** Call with the authenticated account only. Permission for the action is checked separately. */
export function decisionActor(projectId: string, userId: string): DecisionActor | undefined {
  const user = get("user", userId)
  if (!userId || !user || user.id !== userId || get("project", userId) || (user.role !== "owner" && user.role !== "guest")) return
  const owner = user.role === "owner"
  const role = projectRole({ id: user.id, owner }, projectId)
  if (!role) return
  const name = hide(user.name ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim()
  return {
    id: user.id,
    name: !name || name.includes("@") ? (role === "owner" ? "Owner" : "Member") : name.slice(0, 80),
    role: owner ? "global" : role === "owner" ? "project" : "member",
  }
}
