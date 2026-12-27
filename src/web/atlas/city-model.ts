import type { Quest } from "../../types.ts"
import type { CountGroup } from "../counts.ts"
import { cityWaits, type CityWait } from "./city-waits.ts"
import type { City, WorldModel } from "./cities.ts"
import { angelCopy, fullEtaSeen, type AtlasEtaSeen, type AtlasPlaceDetail } from "./model.ts"

export { cityPath } from "../routes.ts"

export type CityCard = {
  quest: Quest
  group: CountGroup
  status: string
  eta: string
  etaSeen?: AtlasEtaSeen
  waits?: readonly CityWait[]
}

const fallbackStatus = { you: "Needs you", run: "Running", wait: "Waiting", done: "Delivered" }

function deliveryTime(quest: Quest): string {
  if (quest.ended === undefined) return "Delivery time unknown"
  const end = new Date(quest.ended)
  if (!Number.isFinite(end.getTime())) return "Delivery time unknown"
  return end.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

/** The world already orders all quests. Its shorter holds list omits older deliveries. */
export function cityCards(
  city: City,
  questById: ReadonlyMap<string, Quest>,
  modelById: Record<string, AtlasPlaceDetail>,
  questGroup: ReadonlyMap<string, CountGroup>,
  archived: boolean,
  world?: WorldModel,
): CityCard[] {
  const waits = world && cityWaits(city, world, questById)
  const cards: CityCard[] = []
  for (const id of city.quests) {
    const quest = questById.get(id)
    if (!quest || quest.state === "stopped") continue
    const counted = archived ? undefined : questGroup.get(id)
    const group = counted ?? (quest.state === "delivered" ? "done" : "wait")
    const place = modelById[id]
    const detail = place?.kind === "quest" ? place : undefined
    const status = detail?.status.now || detail?.sub || fallbackStatus[group]
    const eta = group === "done" ? deliveryTime(quest) : detail?.eta?.text || "Too early to say"
    const shownEta = angelCopy(eta)
    const etaSeen = group === "done" || archived ? undefined : fullEtaSeen(detail?.eta, quest.id)
    const card: CityCard = {
      quest, group, status: angelCopy(status), eta: shownEta,
      ...(etaSeen && etaSeen.text === shownEta ? { etaSeen } : {}),
    }
    const blockers = waits?.get(id)
    if (blockers) card.waits = blockers
    cards.push(card)
  }
  return cards
}
