/** Pin previously saved workspaces before the engine starts. */
import { FLASH_ANGEL } from "./model-sets.ts"
import { all, save } from "./store.ts"

export function pinAngelModels() {
  for (const project of all("project")) {
    if (project.archived || (project.models.judge === FLASH_ANGEL && !project.allowed?.judge?.length)) continue
    const models = { ...project.models, judge: FLASH_ANGEL }
    const allowed = project.allowed?.judge?.length ? { ...project.allowed, judge: [] } : project.allowed
    save("project", { ...project, models, allowed })
  }
}
