import type { Project } from "../../types.ts"
import type { WorldModel } from "./cities.ts"

export const realmStyles = [
  { id: "original", label: "Original map" },
  { id: "ember", label: "Ember" },
  { id: "verdant", label: "Verdant" },
  { id: "frost", label: "Frost" },
] as const

export type RealmStyle = (typeof realmStyles)[number]["id"]

const variants = ["ember", "verdant", "frost"] as const
const cityThresholds = [0, 2, 5, 10, 20]
const realmThresholds = [0, 5, 15, 30, 60, 100]
const fortThresholds = [1, 2, 4, 6, 10, 16, 25, 50, 100, 150, 200]
const storagePrefix = "ichor.atlas.style."
const memory = new Map<string, RealmStyle>()

function realmLevel(delivered: number) {
  return delivered < 100
    ? realmThresholds.filter(threshold => threshold <= delivered).length
    : realmThresholds.length + Math.floor((delivered - 100) / 50)
}

/** Each dimension doubles initially. Expand at level changes so a live update
 * between milestones leaves the camera and roads in place. */
export function realmScale(delivered: number) {
  const level = realmLevel(Math.max(0, delivered))
  return level <= 6 ? 2 + (level - 1) / 10 : 2.5 + Math.log2(level - 5) / 20
}

/** A mature city keeps earning levels after unlocking its largest fort. */
export function cityLevel(delivered: number) {
  return delivered < 20
    ? cityThresholds.filter(threshold => threshold <= delivered).length
    : 4 + Math.floor(delivered / 20)
}

function realmVariant(identity: string) {
  let seed = 0
  for (const char of identity) seed = (Math.imul(seed, 31) + char.codePointAt(0)!) >>> 0
  return seed % variants.length
}

export function growth(world: WorldModel, project: Pick<Project, "id">) {
  // The Citadel counts all workspace deliveries, including those credited to cities.
  const delivered = world.citadel.delivered
  const level = realmLevel(delivered)
  const nextAt = realmThresholds[level] ?? 100 + (level - realmThresholds.length + 1) * 50
  const nextFortAt = fortThresholds.find(n => n > delivered)
  const leading = [...world.cities].sort((a, b) =>
    b.delivered - a.delivered || b.running - a.running || b.quests.length - a.quests.length
    || a.slot - b.slot,
  )[0]
  const specialty = leading?.name ?? ""
  const variant = realmVariant(project.id)
  const style = variants[variant]!
  const unlocked: RealmStyle[] = ["original", style]
  if (level >= 2) unlocked.push(variants[(variant + 1) % variants.length]!)
  if (level >= 3) unlocked.push(variants[(variant + 2) % variants.length]!)
  // The level ledger keeps earned upgrades. Only visible cities compete for the map specialty.
  const cityLevels = (world.historyCities ?? world.cities).map(({ id, name, delivered }) => {
    const level = cityLevel(delivered)
    const nextAt = cityThresholds[level] ?? (level - 3) * 20
    return { id, name, level, delivered, nextAt }
  })
  return {
    level, delivered, nextAt, nextFortAt, specialty, style: style as RealmStyle, unlocked, cityLevels,
    nextStyleAt: level < 3 ? realmThresholds[level] : undefined,
  }
}

export function savedRealmStyle(project: string): RealmStyle | undefined {
  if (memory.has(project)) return memory.get(project)
  try {
    const stored = localStorage.getItem(storagePrefix + project)
    return realmStyles.find(style => style.id === stored)?.id
  } catch {
    return undefined
  }
}

export function saveRealmStyle(project: string, style: RealmStyle) {
  memory.set(project, style)
  try {
    localStorage.setItem(storagePrefix + project, style)
  } catch {
    // The current tab can still keep its look when storage is unavailable.
  }
}
