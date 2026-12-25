/** What a tab of the settings is. How to add one stands in docs/ui.md, "Settings". */
import type { ComponentType } from "react"
import type { Project, Room } from "../../types.ts"
import type { State } from "../live.ts"
import type { AnyUiIconName } from "../game/sigil/icons-more.ts"

export type Role = "owner" | "member" | "guest"
/** Who may see it: everybody, whoever belongs to a God, or only the owner. */
export type Who = "all" | "member" | "owner"
/** Whose settings: of all of Ichor, of one God, or of one room. */
export type Place = "ichor" | "god" | "room"

export type Item = {
  name: string
  /** One short sentence, always seen: what it does, or why one would change it. */
  what: string
  /** One or two sentences behind the "?": what follows from it, and what is usual. */
  help: string
  /** Other words that people look for. */
  words?: string
  who?: Who
}
export type Named = Item & { id: string }
export type Seen = { live: State; role: Role; p?: Project; room?: Room }
export type ViewProps = { p?: Project; room?: Room }
export type Tab = {
  id: string
  place: Place
  name: string
  /** One plain sentence for somebody who never saw Ichor. */
  what: string
  icon: AnyUiIconName
  /** For whom a change counts, when it is not the whole place: "Only this device". */
  scope?: string
  who: Who
  items: Record<string, Named>
  /** The most important values in a few words, for the list. */
  now?: (s: Seen) => string | undefined
  /** False hides it, such as the archive when nothing is in it. */
  shows?: (s: Seen) => boolean
  View: ComponentType<ViewProps>
}

/** The settings of a tab. Their names here are also their addresses: #settings/TAB/NAME, #w/ID/setup/TAB/NAME. */
export const items = <const T extends Record<string, Item>>(x: T) =>
  Object.fromEntries(Object.entries(x).map(([id, v]) => [id, { ...v, id }])) as unknown as { readonly [K in keyof T]: Named }

export const may = (who: Who | undefined, role: Role) => !who || who === "all" || role === "owner" || (who === "member" && role === "member")
export const seesTab = (t: Tab, s: Seen) => may(t.who, s.role) && (t.shows?.(s) ?? true)
export const roleOf = (live: Pick<State, "me">): Role => live.me?.role ?? "owner"

const seg = encodeURIComponent
export const addressOf = (place: Place, space?: string, tab?: string, item?: string) =>
  [place === "ichor" ? "settings" : `${place === "god" ? "w" : "r"}/${space}/setup`, tab && seg(tab), tab && item && seg(item)].filter(Boolean).join("/")
