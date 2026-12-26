/** Fill a missing Angel choice without changing a saved reviewer or its alternatives. */
import { modelList } from "./catalog.ts"
import { angelAvailable } from "./model-list.ts"
import { FLASH_ANGEL } from "./model-sets.ts"
import { all, save } from "./store.ts"

export function defaultAngelModels() {
  for (const project of all("project")) {
    if (project.archived || project.models.judge?.trim()) continue
    save("project", { ...project, models: { ...project.models, judge: FLASH_ANGEL } })
  }
}

/** Only check new choices, so a catalog change cannot block unrelated settings edits. */
export function checkAngelModels(choices: string[]) {
  if (!choices.length) return
  const list = modelList()
  if (choices.some(model => !angelAvailable(list, model))) throw new Error("Choose an Angel model available on beta.")
}
