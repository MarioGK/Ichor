/** The search over all settings: every written word has to be there, and a hit in the name comes first. */
import type { Project } from "../../types.ts"
import { may, seesTab, type Named, type Place, type Seen, type Tab } from "./tab.ts"

export type Hit = { tab: Tab; item?: Named }
export type HitPlace = { place: Place; p?: Project }
export type Found = { hit: Hit; places: HitPlace[] }
const plain = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()

type Ranked = { hit: Hit; rank: number }

function ranked(tabs: readonly Tab[], query: string, s: Seen): Ranked[] {
  const words = plain(query).split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const out: Ranked[] = []
  const look = (hit: Hit, name: string, more: string, rest: string) => {
    const [n, m, r] = [name, more, rest].map(plain) as [string, string, string]
    if (!words.every(w => n.includes(w) || m.includes(w) || r.includes(w))) return
    out.push({ hit, rank: n.startsWith(words.join(" ")) ? 0 : words.every(w => n.includes(w)) ? 1 : words.every(w => n.includes(w) || m.includes(w)) ? 2 : 3 })
  }
  for (const tab of tabs) {
    if (!seesTab(tab, s)) continue
    look({ tab }, tab.name, "", tab.what)
    for (const item of Object.values(tab.items)) if (may(item.who, s.role, s.p)) look({ tab, item }, item.name, `${item.words ?? ""} ${tab.name}`, `${item.what} ${item.help}`)
  }
  return out.sort((a, b) => a.rank - b.rank)
}

export function find(tabs: readonly Tab[], query: string, s: Seen, projects?: readonly Project[]): Hit[] {
  if (projects) return findPlaces(tabs, query, s, projects).map(f => f.hit)
  return ranked(tabs, query, s).map(o => o.hit)
}

/** Settings hits with every workspace where that tab and item are really visible. */
export function findPlaces(tabs: readonly Tab[], query: string, s: Seen, projects: readonly Project[]): Found[] {
  const groups = new Map<string, { hit: Hit; rank: number; places: HitPlace[] }>()
  const add = (place: Place, p: Project | undefined, context: Seen) => {
    for (const { hit, rank } of ranked(tabs.filter(t => t.place === place), query, context)) {
      const key = `${hit.tab.place}\0${hit.tab.id}\0${hit.item?.id ?? ""}`
      const group = groups.get(key)
      if (group) {
        group.rank = Math.min(group.rank, rank)
        if (!group.places.some(x => x.place === place && x.p?.id === p?.id)) group.places.push(p ? { place, p } : { place })
      } else {
        groups.set(key, { hit, rank, places: [p ? { place, p } : { place }] })
      }
    }
  }
  add("ichor", undefined, { ...s, p: undefined })
  for (const p of projects) add("god", p, { ...s, p })
  return [...groups.values()].sort((a, b) => a.rank - b.rank).map(({ hit, places }) => ({ hit, places }))
}
