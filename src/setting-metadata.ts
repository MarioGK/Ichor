/** Static Settings vocabulary shared by the page and server. Visibility never authorizes an order. */
import type { Project } from "./types.ts"

export type Role = "owner" | "member" | "guest"
/** Who may see it: everybody, whoever belongs to a God, project Owners of this God, or only the owner. */
export type Who = "all" | "member" | "projectOwner" | "owner"
/** Whose settings: of all of Ichor, or of one God. */
export type Place = "ichor" | "god"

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

export const may = (who: Who | undefined, role: Role, p?: Pick<Project, "projectOwner">) =>
  !who || who === "all" || role === "owner" || (who === "member" && role === "member") || (who === "projectOwner" && role === "member" && p?.projectOwner === true)

const seg = encodeURIComponent
export const addressOf = (place: Place, space?: string, tab?: string, item?: string) =>
  [place === "ichor" ? "settings" : `w/${seg(String(space))}/setup`, tab && seg(tab), tab && item && seg(item)].filter(Boolean).join("/")

export type SettingContext = {
  role: Role
  p?: Pick<Project, "projectOwner">
  live: { speech: boolean; project: readonly Pick<Project, "archived">[] }
}

export const conditions = {
  speech: ({ live }: SettingContext) => live.speech,
  archived: ({ live }: SettingContext) => live.project.some(p => !!p.archived),
}

export type SettingMetadata = {
  place: Place
  tab: string
  tabName: string
  tabWho: Who
  scope?: string
  condition?: keyof typeof conditions
  item?: string
  name: string
  what: string
  help?: string
  words?: string
  who: Who
}

export const seesSetting = (setting: SettingMetadata, s: SettingContext) =>
  may(setting.tabWho, s.role, s.p) && may(setting.who, s.role, s.p) &&
  (!setting.condition || conditions[setting.condition](s))
