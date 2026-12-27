/** The search over all settings: every written word has to be there, and a hit in the name comes first. */
import { may, seesTab, type Named, type Seen, type Tab } from "./tab.ts"

export type Hit = { tab: Tab; item?: Named }
const plain = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()

export function find(tabs: readonly Tab[], query: string, s: Seen): Hit[] {
  const words = plain(query).split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const out: { hit: Hit; rank: number }[] = []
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
  return out.sort((a, b) => a.rank - b.rank).map(o => o.hit)
}
