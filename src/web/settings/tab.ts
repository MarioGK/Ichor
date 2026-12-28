/** What a tab of the settings is. How to add one stands in docs/ui.md, "Settings". */
import type { ComponentType } from "react"
import type { Project } from "../../types.ts"
import type { State } from "../live.ts"
import type { AnyUiIconName } from "../game/sigil/icons-more.ts"

import { may, type Item, type Named, type Place, type Role, type Who } from "../../setting-metadata.ts"
export { addressOf, may, type Item, type Named, type Place, type Role, type Who } from "../../setting-metadata.ts"

export type Seen = { live: State; role: Role; p?: Project }
export type TabMark = { text: string; tone: "you" | "bad" | "quiet" | "wait"; label?: string }
export type ViewProps = { p?: Project }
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
  /** Optional status badge or offline/attention mark for the list row. */
  mark?: (s: Seen) => TabMark | undefined
  /** False hides it, such as the archive when nothing is in it. */
  shows?: (s: Seen) => boolean
  View: ComponentType<ViewProps>
}

/** The settings of a tab. Their names here are also their addresses: #settings/TAB/NAME, #w/ID/setup/TAB/NAME. */
export const items = <const T extends Record<string, Item>>(x: T) =>
  Object.fromEntries(Object.entries(x).map(([id, v]) => [id, { ...v, id }])) as unknown as { readonly [K in keyof T]: Named }

export const seesTab = (t: Tab, s: Seen) => may(t.who, s.role, s.p) && (t.shows?.(s) ?? true)
export const roleOf = (live: Pick<State, "me">): Role => live.me?.role ?? "owner"
