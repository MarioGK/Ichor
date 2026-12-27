/** Pure rail, grouping, and search logic for the model selector. */
import { API_FLASH, FLASH_ANGEL, OPEN_CODE_FLASH, OPEN_CODE_GLM } from "../model-list.ts"
import { isThere, splitModel } from "../model-words.ts"
import { matchesSearch, type CatalogModel, type ModelGroup } from "./models.tsx"

export const HOME = "home"

export type RailEntry = {
  id: string
  title: string
  mark: string
  count: number
  off: boolean
}

const KNOWN_MARKS: Record<string, string> = {
  anthropic: "A",
  google: "G",
  openai: "O",
  "z.ai": "Z",
  deepseek: "D",
  opencode: "OC",
}

const MAKER_PREFIX = "maker-"

export function markOf(maker: string): string {
  const s = maker.trim()
  if (!s) return "?"
  const known = KNOWN_MARKS[s.toLowerCase()]
  if (known) return known
  return s.slice(0, 1).toUpperCase() + s.slice(1, 2)
}

/** Compare the full catalogue, even when the current tab or search shows only one provider. */
export function providerLabels(models: readonly CatalogModel[]): Map<string, string> {
  const groups = new Map<string, CatalogModel[]>()
  for (const model of models) {
    const pair = JSON.stringify([model.maker, model.name])
    const group = groups.get(pair)
    if (group) group.push(model)
    else groups.set(pair, [model])
  }
  const labels = new Map<string, string>()
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const providers = group.map(m => splitModel(m.key).provider)
    if (new Set(providers).size > 1) {
      group.forEach((m, i) => labels.set(m.key, `via ${providers[i]}`))
    }
  }
  const flashCount = models.filter(m => m.key === FLASH_ANGEL || m.key === API_FLASH || m.key === OPEN_CODE_FLASH).length
  for (const { key } of models) {
    if (!key.startsWith("opencode/")) continue
    if (key === OPEN_CODE_GLM) labels.set(key, "via Z.ai Coding Plan")
    else if (flashCount > 1 && key === FLASH_ANGEL) labels.set(key, "via OpenCode Go (CLI Proxy)")
    else if (flashCount > 1 && key === API_FLASH) labels.set(key, "via OpenCode Go (CLI Proxy API)")
    else if (flashCount > 1 && key === OPEN_CODE_FLASH) labels.set(key, "via OpenCode Go (direct)")
    else labels.set(key, "via OpenCode Go")
  }
  return labels
}

export function railOf(models: readonly CatalogModel[]): RailEntry[] {
  let favCount = 0
  const counts = new Map<string, number>()

  for (const m of models) {
    const avail = isThere(m)
    if (avail && m.star) favCount++
    counts.set(m.maker, (counts.get(m.maker) ?? 0) + (avail ? 1 : 0))
  }

  const makers: RailEntry[] = []
  for (const [maker, count] of counts) {
    makers.push({
      id: `${MAKER_PREFIX}${maker}`,
      title: maker,
      mark: markOf(maker),
      count,
      off: count === 0,
    })
  }

  makers.sort((a, b) => (a.off === b.off ? 0 : a.off ? 1 : -1) || a.title.localeCompare(b.title))

  return [
    { id: HOME, title: "Favourites", mark: "", count: favCount, off: false },
    ...makers,
  ]
}

export function listFor(
  models: readonly CatalogModel[],
  rail: string,
  inUseValues: readonly string[],
  firstTitle?: string,
): ModelGroup[] {
  if (rail === HOME) {
    const inUseOrder: string[] = []
    const inUseSet = new Set<string>()
    for (const value of inUseValues) {
      const k = splitModel(value).key
      if (k && !inUseSet.has(k)) {
        inUseSet.add(k)
        inUseOrder.push(k)
      }
    }

    const availByKey = new Map<string, CatalogModel>()
    for (const m of models) {
      if (isThere(m) && !availByKey.has(m.key)) availByKey.set(m.key, m)
    }

    const inUse: CatalogModel[] = []
    const shown = new Set<string>()
    for (const key of inUseOrder) {
      const m = availByKey.get(key)
      if (m) {
        inUse.push(m)
        shown.add(m.key)
      }
    }

    const favs: CatalogModel[] = []
    for (const m of availByKey.values()) {
      if (m.star && !shown.has(m.key)) {
        favs.push(m)
        shown.add(m.key)
      }
    }
    favs.sort((a, b) => a.maker.localeCompare(b.maker) || a.name.localeCompare(b.name))

    const groups: ModelGroup[] = []
    if (inUse.length) groups.push({ id: "in-use", title: firstTitle ?? "In use", items: inUse })
    if (favs.length) groups.push({ id: "favourites", title: "Favourites", items: favs })
    return groups
  }

  if (!rail.startsWith(MAKER_PREFIX)) return []

  const maker = rail.slice(MAKER_PREFIX.length)
  const avail: CatalogModel[] = []
  const unavail: CatalogModel[] = []
  for (const m of models) {
    if (m.maker !== maker) continue
    if (isThere(m)) avail.push(m)
    else unavail.push(m)
  }

  avail.sort((a, b) => (a.star === b.star ? 0 : a.star ? -1 : 1) || a.name.localeCompare(b.name))
  unavail.sort((a, b) => a.name.localeCompare(b.name))

  const groups: ModelGroup[] = []
  if (avail.length) groups.push({ id: rail, title: maker, items: avail })
  if (unavail.length) groups.push({ id: "unavailable", title: "Unavailable", unavailable: true, items: unavail })
  return groups
}

function nameRank(name: string, q: string): number {
  const low = name.trim().toLowerCase()
  if (low.startsWith(q)) return 0
  let at = low.indexOf(q)
  while (at !== -1) {
    if (at === 0 || /[\s\-_/]/.test(low[at - 1]!)) return 1
    at = low.indexOf(q, at + 1)
  }
  return 2
}

export function findModels(models: readonly CatalogModel[], query: string): CatalogModel[] {
  const q = query.trim().toLowerCase().replace(/\s+/g, " ")
  if (!q) return []
  return models
    .filter(m => matchesSearch(m, query))
    .sort((a, b) => {
      const availDiff = (isThere(a) ? 0 : 1) - (isThere(b) ? 0 : 1)
      if (availDiff !== 0) return availDiff
      const rankDiff = nameRank(a.name, q) - nameRank(b.name, q)
      if (rankDiff !== 0) return rankDiff
      if (a.star !== b.star) return a.star ? -1 : 1
      return a.name.localeCompare(b.name)
    })
}

export function startRail(models: readonly CatalogModel[], inUseValues: readonly string[]): string {
  if (listFor(models, HOME, inUseValues).some(g => g.items.length > 0)) return HOME
  const firstOpen = railOf(models).find(entry => entry.id !== HOME && !entry.off)
  return firstOpen ? firstOpen.id : HOME
}
