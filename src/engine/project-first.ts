import { projectRole } from "../access.ts"
import { canMarkFirst } from "../first.ts"
import { wakeEngine } from "../hear.ts"
import type { QuestDecision } from "../quest-decision.ts"
import { all, get, save } from "../store.ts"
import type { Quest } from "../types.ts"
import { happened } from "./record.ts"

/** The scoped action must never enter the global mark/worker reservation path. */
export function putProjectFirst(quest: Quest, by: string, decision?: QuestDecision) {
  const q = get("quest", quest.id)
  if (!q || (decision && q !== quest) || q.project !== quest.project || !canMarkFirst(q) || get("project", q.project)?.archived
    || projectRole({ id: by, owner: false }, q.project) !== "owner") return false
  if (q.projectFirst) return true
  for (const other of all("quest")) {
    if (other.project === q.project && other.projectFirst) save("quest", { ...other, projectFirst: undefined })
  }
  save("quest", { ...q, projectFirst: true, ...(decision && { events: happened(q, { what: "decision", decision }) }) })
  wakeEngine()
  return true
}
