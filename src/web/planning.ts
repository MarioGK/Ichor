import type { PlanDraft, PlanRequest } from "../plan-draft.ts"
import { change } from "./live.ts"

/** Scoped to the requesting socket. Never put private history in the shared live store. */
export async function planRequest<T extends PlanRequest>(request: T): Promise<T extends { action: "list" } ? PlanDraft[] : PlanDraft> {
  const answer = await change("brainstorm", request, request.action === "start" ? 30_000 : 12_000)
  if (!answer.ok) throw new Error(answer.why)
  if (!answer.output) throw new Error("No reply. Reopen the draft to check it.")
  return JSON.parse(answer.output)
}
