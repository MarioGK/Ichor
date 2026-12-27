import type { Leader, Project, Quest } from "./types.ts"
import { cityKey as field, cityLife } from "./city-life.ts"

type Places = NonNullable<Project["places"]>

function founders(project: Project, leaders: readonly Leader[]) {
  const first = new Map<string, Leader>()
  for (const leader of leaders) {
    if (leader.project !== project.id || !leader.field) continue
    const key = field(leader.field)
    if (!key) continue
    const old = first.get(key)
    if (!old || leader.at < old.at || (leader.at === old.at && leader.id.localeCompare(old.id) < 0)) {
      first.set(key, leader)
    }
  }
  return first
}

// Between field edits Atlas may never open. Keep empty fields for the rename transfer.
export function refreshFounders(project: Project, leaders: readonly Leader[]): Places | undefined {
  if (!project.places || project.archived) return project.places
  const first = founders(project, leaders)
  let places = project.places
  for (const [key, current] of Object.entries(project.places)) {
    const leader = first.get(key)
    if (!leader || current.founder === leader.id) continue
    if (places === project.places) places = { ...places }
    places[key] = { ...current, founder: leader.id }
  }
  return places
}

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function valid(value: unknown): value is Places[string] {
  return record(value) && typeof value.slot === "number" && Number.isSafeInteger(value.slot)
    && value.slot >= 0 && value.slot <= 100_000
    && typeof value.founder === "string" && value.founder.trim().length > 0
}

function checked(proposed: unknown) {
  if (!record(proposed)) throw new Error("Expected city places")
  const entries = new Map<string, Places[string]>()
  for (const [raw, place] of Object.entries(proposed)) {
    const key = field(raw)
    if (!key || entries.has(key) || !valid(place)) throw new Error("Invalid city place")
    entries.set(key, { slot: place.slot, founder: place.founder })
  }
  return entries
}

function eligible(project: Project, leaders: readonly Leader[], quests: readonly Quest[]) {
  const ids = new Map([...founders(project, leaders)].map(([key, l]) => [key, l.id]))
  if (quests.length) {
    for (const city of cityLife(project, quests, leaders, 0).cities) ids.set(city.key, city.founder)
  }
  return ids
}

export function mergePlaces(project: Project, leaders: readonly Leader[], proposed: unknown, quests: readonly Quest[] = []): Places {
  const entries = checked(proposed)
  const first = eligible(project, leaders, quests)
  const known = project.places ?? {}
  const places = new Map(Object.entries(known))
  const reserved = new Set<number>()
  const orphan = new Map<string, string>()
  for (const [key, place] of places) {
    reserved.add(place.slot)
    if (!first.has(key)) orphan.set(place.founder, key)
  }

  // Move reservations before any new city can claim a slot.
  let changed = false
  const additions: [string, Places[string]][] = []
  for (const [key, place] of entries) {
    if (first.get(key) !== place.founder) continue
    const current = places.get(key)
    if (current) {
      if (current.founder === place.founder) continue
      places.set(key, { ...current, founder: place.founder })
      changed = true
      continue
    }
    const old = orphan.get(place.founder)
    if (old) {
      places.set(key, places.get(old)!)
      places.delete(old)
      changed = true
    } else {
      additions.push([key, place])
    }
  }

  let free = 0
  additions.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  for (const [key, place] of additions) {
    if (reserved.has(place.slot)) {
      while (reserved.has(free)) free++
      place.slot = free
    }
    reserved.add(place.slot)
    places.set(key, place)
    changed = true
  }
  return changed ? Object.fromEntries(places) : known
}

export function proposePlaces(project: Project, next: Places, leaders: readonly Leader[], quests: readonly Quest[] = []): Places | undefined {
  if (project.archived) return
  const first = eligible(project, leaders, quests)
  const changes = Object.entries(next).filter(([key, place]) =>
    valid(place) && first.get(key) === place.founder && project.places?.[key]?.founder !== place.founder,
  )
  return changes.length ? Object.fromEntries(changes) : undefined
}
