import { canRun, modelList } from "./catalog.ts"
import { deepSeek } from "./models.ts"
import { positiveCatalogServers } from "./task-routing-match.ts"
import type { Server, Task } from "./types.ts"

// A suggested repair model is a candidate only while the selected role is limited.
export type Preference = { limitAlternative?: string }

export function chosenFields(decision: Pick<Task, "model" | "modelSource" | "modelWhy" | "rule" | "stands">) {
  const { model, modelSource, modelWhy, rule, stands } = decision
  return { model, modelSource, modelWhy, rule, stands }
}

export function supportsTask(s: Server, model: string) {
  if (!deepSeek(model)) return canRun(s, model)
  return positiveCatalogServers(model, [s], { list: modelList(), canRun }, Date.now()).length > 0
}
