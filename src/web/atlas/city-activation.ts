import type { Quest } from "../../types.ts"
import type { City } from "./cities.ts"
import { cityPath } from "./city-model.ts"
import type { AtlasPlaceDetail } from "./model.ts"
import type { SheetData } from "./sheet.tsx"

export function cityDestination(projectId: string, cities: readonly City[], id: string) {
  const city = cities.find(c => c.id === id)
  return city && cityPath(projectId, city.key)
}

export function questSheet(
  questId: string,
  questById: ReadonlyMap<string, Quest>,
  modelById: Record<string, AtlasPlaceDetail>,
  archived: boolean,
): Extract<SheetData, { kind: "quest" }> | null {
  const detail = modelById[questId]
  const quest = questById.get(questId)
  if (!detail || detail.kind !== "quest" || !quest) return null
  return {
    kind: "quest",
    quest,
    status: detail.status,
    glance: detail.glance,
    eta: detail.eta,
    archived,
    campaignName: detail.campaign?.name,
  }
}

/** Only a world tap can skip the city page. Explicit city links always open the list. */
export function activateCity(
  projectId: string,
  cities: readonly City[],
  id: string,
  buildQuestSheet: (questId: string) => ReturnType<typeof questSheet>,
  selectQuest: (questId: string) => void,
  navigate: (path: string) => void,
) {
  const city = cities.find(c => c.id === id)
  if (!city) return
  if (city.quests.length === 1) {
    const questId = city.quests[0]!
    if (buildQuestSheet(questId)) return selectQuest(questId)
  }
  const path = cityDestination(projectId, cities, id)
  if (path) navigate(path)
}
