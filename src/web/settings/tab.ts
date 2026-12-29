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
  what: string
  icon: AnyUiIconName
  scope?: string
  who: Who
  items: Record<string, Named>
  now?: (s: Seen) => string | undefined
  mark?: (s: Seen) => TabMark | undefined
  shows?: (s: Seen) => boolean
  View: ComponentType<ViewProps>
}

export const items = <const T extends Record<string, Item>>(x: T) =>
  Object.fromEntries(Object.entries(x).map(([id, v]) => [id, { ...v, id }])) as unknown as { readonly [K in keyof T]: Named }

export const seesTab = (t: Tab, s: Seen) => may(t.who, s.role, s.p) && (t.shows?.(s) ?? true)
export const roleOf = (live: Pick<State, "me">): Role => live.me?.role ?? "owner"
