import type { Leader, Project, Quest } from "./types.ts"

type Assignment = NonNullable<Quest["city"]>
type City = {
  key: string
  name: string
  founder: string
  founderAt: number
  leaders: string[]
  quests: Quest[]
  visible: boolean
}
const day = 86_400_000
const clean = (text: string) => text.replace(/\s+/g, " ").trim()
export const cityKey = (text: string) => clean(text).toLowerCase()
const oldest = (a: Leader | Quest, b: Leader | Quest) => a.at - b.at || a.id.localeCompare(b.id)

function outstanding(q: Quest) {
  return (q.state !== "delivered" && q.state !== "stopped")
    || q.questions?.some(question => question.state === "open")
    || (!!q.undo && q.undo.state !== "taken")
}

// Old documents may have no ended time, or retain a delivery time after a take-back.
function lastEnd(q: Quest) {
  let at = q.ended ?? q.at
  for (const event of q.events ?? []) {
    if (event.what === "delivered" || event.what === "stopped") at = Math.max(at, event.at)
  }
  for (const question of q.questions ?? []) at = Math.max(at, question.ended ?? 0)
  if (q.undo?.state === "taken") at = Math.max(at, q.undo.at)
  return at
}

export function cityIdleAt(old: Quest | undefined, next: Quest, now: number) {
  if (outstanding(next)) return undefined
  if (!old) return next.cityIdleAt ?? lastEnd(next)
  if (!outstanding(old)) return old.cityIdleAt ?? lastEnd(old)
  const end = lastEnd(next)
  return end > lastEnd(old) ? end : now
}

// Reservation keys are shared with members. Never copy arbitrary wish text into them.
const topics = [
  "Billing payment invoice checkout refund", "Access login auth authentication permission signin password",
  "Storage database cache sql persistence", "Backups backup restore", "Search indexing",
  "Atlas map city cities road", "Navigation route routing sidebar", "Interface layout css theme design ui",
  "Mobile phone ios android", "Voice audio microphone", "Conversations chat message inbox",
  "Alerts notification push", "Delivery deploy release shipping", "Servers server fleet worker",
  "Models model quota", "History timeline", "Security privacy", "Documentation docs handbook",
  "Performance speed latency", "Testing test regression", "Files file upload attachment",
  "Calendar schedule scheduling", "Analytics chart metric", "Network reconnect offline",
]
function singular(w: string) {
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y"
  return w.length > 3 && /[^su]s$/.test(w) ? w.slice(0, -1) : w
}
const topic = new Map<string, string>()
for (const group of topics) {
  const names = group.split(" ")
  for (const word of names) topic.set(singular(word.toLowerCase()), names[0]!)
}
const common = new Set(("the and for with from into that this are all can how when not has now " +
  "add fix make change update improve new old build create keep show use allow support remove " +
  "work general quest task page user feature issue bug check need should please more goal example implement ensure better existing").split(" "))
function terms(text: string) {
  const words = text.toLowerCase().match(/\p{L}[\p{L}\p{N}]+/gu) ?? []
  return new Set(words.filter(w => !common.has(w)).map(singular)
    .filter(w => !common.has(w) && (w.length > 2 || topic.has(w))))
}
const goalTerms = (q: Quest) => terms((q.goal ?? "").slice(0, 240))

function resolve(project: Project, quests: readonly Quest[], leaders: readonly Leader[]) {
  const local = quests.filter(q => q.project === project.id).sort(oldest)
  const needsMatch = local.some(q => !q.city)
  const crew = leaders.filter(l => l.project === project.id).sort(oldest)
  const cities = new Map<string, City>()
  const localIds = new Set(crew.map(l => l.id))
  const byLeader = new Map<string, City>()
  const assigned = new Map<string, City>()
  const fields = new Map<string, City[]>()
  const related = new Map<string, Set<City>>()
  const campaigns = new Map<string, City>()
  function establish({ key, name, founder, at }: Assignment) {
    key = cityKey(key)
    const existing = cities.get(key)
    if (existing) return existing
    const city: City = { key, name: clean(name), founder, founderAt: at, leaders: [], quests: [], visible: false }
    cities.set(key, city)
    for (const word of terms(key)) {
      const list = fields.get(word) ?? []
      list.push(city)
      fields.set(word, list)
    }
    return city
  }
  for (const l of crew) {
    const key = cityKey(l.field || "")
    if (!key || key === "general") continue
    const city = establish({ key, name: l.field, founder: l.id, at: l.at })
    city.leaders.push(l.id)
    byLeader.set(l.id, city)
  }
  function index(q: Quest, city: City, words?: Set<string>) {
    assigned.set(q.id, city)
    // A map refresh with saved assignments needs no text index.
    if (!needsMatch) return
    if (q.campaign) campaigns.set(q.campaign.id, city)
    if (!words) {
      words = terms(q.title ?? "")
      if (!words.size) words = goalTerms(q)
    }
    for (const word of words) {
      const list = related.get(word) ?? new Set<City>()
      list.add(city)
      related.set(word, list)
    }
  }
  // A simultaneous arrival may sort before the work already saved in this workspace.
  for (const q of local) if (q.city) index(q, establish(q.city))

  function match(q: Quest, words: Set<string>) {
    const linked = (q.part && assigned.get(q.part.from)) || (q.fault && assigned.get(q.fault))
      || (q.campaign && campaigns.get(q.campaign.id))
    if (linked) return linked
    const scores = new Map<City, number>()
    let label: string | undefined
    for (const word of words) {
      const domain = topic.get(word)
      label ??= domain
      for (const city of fields.get(word) ?? []) scores.set(city, (scores.get(city) ?? 0) + 8)
      const specialty = domain && cities.get(cityKey(domain))
      if (specialty) scores.set(specialty, (scores.get(specialty) ?? 0) + 4)
      for (const city of related.get(word) ?? []) scores.set(city, (scores.get(city) ?? 0) + 1)
    }
    let best: City | undefined, high = 0
    for (const [city, score] of scores) {
      if (score > high) { high = score; best = city }
    }
    if (best) return best
    const name = label ?? `Outpost Q${q.n}`
    return establish({ key: cityKey(name), name, founder: `quest:${q.id}`, at: q.at })
  }

  const idle = new Map<City, number>()
  for (const q of local) {
    let city = assigned.get(q.id)
    if (!city) {
      const words = terms(q.title ?? "")
      const specialty = q.hero && byLeader.get(q.hero)
      if (!specialty) {
        const generic = !words.size
        for (const word of goalTerms(q)) {
          if (generic || fields.has(word) || topic.has(word)) words.add(word)
        }
      }
      city = specialty || match(q, words)
      index(q, city, words)
    }
    if (q.hero && localIds.has(q.hero) && !city.leaders.includes(q.hero)) city.leaders.push(q.hero)
    if (q.state !== "stopped") city.quests.push(q)
    const end = outstanding(q) ? Infinity : q.cityIdleAt ?? lastEnd(q)
    idle.set(city, Math.max(idle.get(city) ?? -Infinity, end))
  }
  return { assigned, idle }
}

export function assignCity(project: Project, q: Quest, quests: readonly Quest[], leaders: readonly Leader[]): Assignment {
  const { assigned } = resolve(project, [...quests.filter(other => other.id !== q.id), q], leaders)
  const { key, name, founder, founderAt } = assigned.get(q.id)!
  return { key, name, founder, at: founderAt }
}

export function cityLife(project: Project, quests: readonly Quest[], leaders: readonly Leader[], now: number) {
  const { idle } = resolve(project, quests, leaders)
  let nextExpiry: number | undefined
  // Leader fields are candidates only. A reservation starts with actual work.
  for (const [city, end] of idle) {
    const expiry = end + day
    city.visible = now < expiry
    if (city.visible && Number.isFinite(expiry) && (nextExpiry === undefined || expiry < nextExpiry)) nextExpiry = expiry
  }
  return { cities: [...idle.keys()], ...(nextExpiry !== undefined && { nextExpiry }) }
}
