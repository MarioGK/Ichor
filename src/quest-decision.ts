import type { ActionWhat } from "./status.ts"

export type DecisionActor = {
  id: string
  name: string
  role: "global" | "project" | "member"
}

export type QuestDecision = {
  actor: DecisionActor
  action: ActionWhat | "priority" | "reject" | "quest.model" | "approveMissingVerdict"
}
