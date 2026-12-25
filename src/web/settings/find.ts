/** Pure settings search across name, help, words and tab name, ignoring case and accents. */
import { settings, tabFor, type Place, type SettingDef, type SettingId, type TabDef } from "./list.ts"

export type ScopeRef = boolean | string | { id: string; name?: string }

export type FindOptions = {
  /** When true, hides every owner-only tab and setting. */
  guest?: boolean
  /** Current God context ("from a God"): string/object names it and puts its hits first on ties; false hides God settings. */
  god?: ScopeRef
  /** Optional Room context: string/object names it; false hides Room settings. */
  room?: ScopeRef
}

export type SettingHit = {
  id: SettingId
  setting: SettingDef
  tab: TabDef["id"]
  tabName: string
  place: Place
  /** Plain label of whose setting this is ("Ichor", the God's name or "God", or the Room's name or "Room"). */
  whose: string
  /** Strongest part that matched the query. */
  match: "name" | "words" | "tab" | "help"
  /** True when this hit belongs to the active God (or Room) context passed to find(). */
  here: boolean
}

/** Lowercases and strips accents/diacritics so search matches regardless of case or accents. */
export function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ß/g, "ss")
    .toLowerCase()
    .trim()
}

type Indexed = {
  setting: SettingDef
  tab: TabDef
  who: "owner" | "both"
  name: string
  words: string
  tabName: string
  help: string
  all: string
  order: number
}

const index: readonly Indexed[] = (settings as readonly SettingDef[]).map((setting, order) => {
  const tab = tabFor(setting.place, setting.tab)
  if (!tab) throw new Error(`Setting "${setting.id}" refers to missing tab ${setting.place}/${setting.tab}.`)
  const name = normalize(setting.name)
  const words = normalize((setting.words ?? []).join(" "))
  const tabName = normalize(tab.name)
  const help = normalize(setting.help)
  const who = setting.who === "owner" || tab.who === "owner" ? "owner" : "both"
  return {
    setting,
    tab,
    who,
    name,
    words,
    tabName,
    help,
    all: `${name} ${words} ${tabName} ${help}`,
    order,
  }
})

function scopeLabel(ref: ScopeRef | undefined, fallback: string): string {
  if (typeof ref === "string" && ref.trim()) return ref.trim()
  if (ref && typeof ref === "object") {
    const label = ref.name?.trim() || ref.id.trim()
    if (label) return label
  }
  return fallback
}

function isActiveScope(ref: ScopeRef | undefined): boolean {
  if (typeof ref === "boolean") return ref
  if (typeof ref === "string") return ref.trim().length > 0
  return Boolean(ref && (ref.id || ref.name))
}

/**
 * Finds settings matching every word in `query` across name, help, words and tab name,
 * ignoring case and accents. Hits in the setting name always come first.
 * Guests never see owner-only tabs or settings.
 */
export function find(query: string, opts: FindOptions = {}): SettingHit[] {
  const tokens = normalize(query).split(/\s+/).filter(Boolean)
  if (!tokens.length) return []

  const guest = Boolean(opts.guest)
  const allowGod = !guest && opts.god !== false
  const allowRoom = opts.room !== false
  const godActive = allowGod && isActiveScope(opts.god)
  const roomActive = allowRoom && isActiveScope(opts.room)
  const godName = scopeLabel(opts.god, "God")
  const roomName = scopeLabel(opts.room, "Room")
  const joined = tokens.join(" ")

  const ranked: { hit: SettingHit; tier: number; bonus: number; localRank: number; order: number }[] = []

  for (const item of index) {
    if (guest && item.who === "owner") continue
    if (item.setting.place === "god" && !allowGod) continue
    if (item.setting.place === "room" && !allowRoom) continue
    if (!tokens.every(w => item.all.includes(w))) continue

    const allInName = tokens.every(w => item.name.includes(w))
    const someInName = allInName || tokens.some(w => item.name.includes(w))
    const inWords = tokens.some(w => item.words.includes(w))
    const inTab = tokens.some(w => item.tabName.includes(w))

    let tier: number
    let match: SettingHit["match"]
    let bonus = 0
    if (allInName) {
      tier = 0
      match = "name"
      if (item.name === joined) bonus = 0
      else if (item.name.startsWith(joined)) bonus = 1
      else bonus = 2
    } else if (someInName) {
      tier = 1
      match = "name"
    } else if (inWords) {
      tier = 2
      match = "words"
    } else if (inTab) {
      tier = 3
      match = "tab"
    } else {
      tier = 4
      match = "help"
    }

    const here =
      (godActive && item.setting.place === "god") ||
      (roomActive && item.setting.place === "room")
    const whose =
      item.setting.place === "ichor"
        ? "Ichor"
        : item.setting.place === "god"
          ? godName
          : roomName

    ranked.push({
      hit: {
        id: item.setting.id,
        setting: item.setting,
        tab: item.tab.id,
        tabName: item.tab.name,
        place: item.setting.place,
        whose,
        match,
        here,
      },
      tier,
      bonus,
      localRank: here ? 0 : 1,
      order: item.order,
    })
  }

  ranked.sort((a, b) =>
    a.tier - b.tier ||
    a.bonus - b.bonus ||
    a.localRank - b.localRank ||
    a.order - b.order,
  )

  return ranked.map(r => r.hit)
}
