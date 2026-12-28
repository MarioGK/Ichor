import { settingSource } from "./settings.generated.ts"
import type { Entry } from "./types.ts"

const plain = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim()
const noise = new Set("a an and are can do does for how i is it me my of on please the to what when why would you".split(" "))

export function rank(query: string, visible: readonly Entry[]) {
  if (typeof query !== "string" || query.length > 256 || /[\x00-\x1f]/.test(query)) return []
  if (/^(setting|order|control|move)\./.test(query)) return visible.filter(e => e.id === query)
  const phrase = plain(query)
  const words = [...new Set(phrase.split(" ").filter(w => w && !noise.has(w)))]
  if (!words.length || words.length > 32) return []
  const fallback = /\b(model|models|quota|limit|fallback)\b/.test(phrase) && /\b(ask\w*|switch\w*|replace\w*|fallback|permission|instead)\b/.test(phrase)
  const workers = /\b(worker|workers|server|servers|builders|machines|capacity)\b/.test(phrase) &&
    /\b(unavailable|available|offline|stuck|waiting|busy|room|capacity|run|idle|down|full|blocked|why)\b/.test(phrase)
  function score(e: Entry) {
    const meta = e.sources.flatMap(s => s.kind === "setting" ? [settingSource(s.place, s.tab, s.item)] : [])
    const names = [e.title, e.id, ...e.aliases, ...meta.map(m => m.name)].map(plain)
    const more = plain(meta.map(m => [m.tabName, m.words].join(" ")).join(" "))
    const help = plain([e.description, ...meta.flatMap(m => [m.what, m.help])].join(" "))
    let points = names.includes(phrase) ? 1000 : 0
    if (fallback && meta.some(m => m.item === "fallback")) points += 500
    if (workers && e.id === "control.fleet.capacity") points += 500
    if (workers && meta.some(m => m.tab === "servers" && m.place === "god")) points += 400
    for (const word of words) {
      const hit = (text: string) => text.split(" ").some(token => token === word || word.length >= 4 && token.startsWith(word))
      points += names.some(hit) ? 12 : hit(more) ? 6 : hit(help) ? 2 : 0
    }
    return points
  }
  return visible.map(entry => ({ entry, score: score(entry) })).filter(x => x.score)
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id, "en")).slice(0, 12).map(x => x.entry)
}
