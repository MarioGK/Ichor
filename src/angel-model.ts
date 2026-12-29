import { modelList } from "./catalog.ts"
import { validateAngelModels } from "./angel-choice.ts"
import { FLASH_ANGEL } from "./model-sets.ts"
import { all, save } from "./store.ts"

export function defaultAngelModels() {
  for (const project of all("project")) {
    if (project.archived || project.models.judge?.trim()) continue
    save("project", { ...project, models: { ...project.models, judge: FLASH_ANGEL } })
  }
}

export function checkAngelModels(choices: string[]) {
  if (!choices.length) return
  validateAngelModels(choices, modelList())
}
