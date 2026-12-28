import { angelAvailable, type ModelList } from "./model-list.ts"

export function validateAngelModels(choices: string[], list: ModelList) {
  if (choices.some(model => !angelAvailable(list, model))) throw new Error("Choose an Angel model available on beta.")
}
