import type { Quest } from "../../types.ts"
import { citadelPath, cityPath } from "../routes.ts"
import type { City, WorldModel } from "./cities.ts"
import { angelCopy } from "./model.ts"

export type CityWait = {
  id: string
  n: number
  title: string
  location: string
  href: string
  local: boolean
}

function open(q: Quest | undefined): q is Quest {
  return !!q && q.state !== "delivered" && q.state !== "stopped" && !(q.state === "stuck" && q.pushed)
}

export function cityWaits(
  city: City,
  world: WorldModel,
  questById: ReadonlyMap<string, Quest>,
): ReadonlyMap<string, readonly CityWait[]> {
  const targets = new Map<string, { quest: Quest; destination?: City }>()
  function index(ids: readonly string[], destination?: City) {
    for (const id of ids) {
      const quest = questById.get(id)
      if (open(quest)) targets.set(`${quest.project}:${quest.n}`, { quest, destination })
    }
  }
  for (const destination of world.cities) index(destination.quests, destination)
  index(world.citadel.quests)

  const waits = new Map<string, CityWait[]>()
  for (const id of city.quests) {
    const source = questById.get(id)
    if (!open(source) || source.anyway) continue
    // Behind records actual holds. Only inferred pre-plan waits exclude the fast lane.
    const behind = new Set(source.behind)
    const after = source.plan || source.small ? [] : source.after ?? []
    const list: CityWait[] = []
    for (const n of new Set([...behind, ...after])) {
      if (!Number.isInteger(n) || n <= 0 || n === source.n) continue
      const target = targets.get(`${source.project}:${n}`)
      if (!target || (target.quest.small && !behind.has(n))) continue
      const { quest, destination } = target
      const local = destination?.key === city.key
      list.push({
        id: quest.id,
        n,
        title: angelCopy(quest.title),
        location: local ? "Here in this city" : destination?.name ?? "At the citadel",
        href: "#" + (destination ? cityPath(source.project, destination.key, quest.id) : citadelPath(source.project)),
        local,
      })
    }
    if (list.length) waits.set(id, list)
  }
  return waits
}
