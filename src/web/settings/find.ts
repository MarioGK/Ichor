/** The search over all settings: every written word has to be there, and a hit in the name comes first. */
import type { Project } from "../../types.ts"
import { may, seesTab, type Named, type Place, type Seen, type Tab } from "./tab.ts"

export type Hit = { tab: Tab; item?: Named }
export type HitPlace = { place: Place; p?: Project }
export type Found = { hit: Hit; places: HitPlace[] }
const plain = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()

type Ranked = { hit: Hit; rank: number }

function ranked(tabs: readonly Tab[], query: string): Ranked[] {
  const words = plain(query).split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const out: Ranked[] = []
  const look = (hit: Hit, name: string, more: string, rest: string) => {
    const [n, m, r] = [name, more, rest].map(plain) as [string, string, string]
    if (!words.every(w => n.includes(w) || m.includes(w) || r.includes(w))) return
    out.push({ hit, rank: n.startsWith(words.join(" ")) ? 0 : words.every(w => n.includes(w)) ? 1 : words.every(w => n.includes(w) || m.includes(w)) ? 2 : 3 })
  }
  for (const tab of tabs) {
    look({ tab }, tab.name, "", tab.what)
    for (const item of Object.values(tab.items)) look({ tab, item }, item.name, `${item.words ?? ""} ${tab.name}`, `${item.what} ${item.help}`)
  }
  return out.sort((a, b) => a.rank - b.rank)
}

function visible({ tab, item }: Hit, s: Seen) {
  return seesTab(tab, s) && may(item?.who, s.role, s.p)
}

export function find(tabs: readonly Tab[], query: string, s: Seen, projects?: readonly Project[]): Hit[] {
  if (projects) return findPlaces(tabs, query, s, projects).map(f => f.hit)
  return ranked(tabs, query).filter(({ hit }) => visible(hit, s)).map(o => o.hit)
}

/** Rank each description once. Check visibility against each actual workspace, including custom tab predicates. */
export function findPlaces(tabs: readonly Tab[], query: string, s: Seen, projects: readonly Project[]): Found[] {
  const matches = ranked(tabs, query)
  if (!matches.length) return []
  const global = { ...s, p: undefined }
  const workspaces = Array.from(new Map(projects.map(p => [p.id, p])).values(), p => ({ ...s, p }))
  const found: Found[] = []
  for (const { hit } of matches) {
    if (hit.tab.place === "ichor") {
      if (visible(hit, global)) found.push({ hit, places: [{ place: "ichor" }] })
      continue
    }
    const places: HitPlace[] = []
    for (const local of workspaces) if (visible(hit, local)) places.push({ place: "god", p: local.p })
    if (places.length) found.push({ hit, places })
  }
  return found
}
