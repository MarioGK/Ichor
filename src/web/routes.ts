/** Single table of all routed pages in Ichor, free of React and of the DOM. */
import { parse } from "regexparam"
import type { Quest, Tavern } from "../types.ts"

export type Who = "owner" | "guest" | "both"
export type PageKind = "chat" | "servers" | "quota" | "inbox" | "skills" | "folder" | "schedules" | "settings" | "setup" | "history" | "world" | "effects"
export type ViewKind = "chat" | "atlas" | "menu" | "board" | "quest" | "page"

export const routes = [
  { name: "home", pattern: "", who: "both", page: "chat", view: "chat" },
  { name: "menu", pattern: "menu", who: "both", page: "chat", view: "menu" },
  { name: "workspace-atlas", pattern: "w/:workspace", who: "owner", page: "chat", view: "atlas" },
  { name: "workspace-chat", pattern: "w/:workspace/chat", who: "owner", page: "chat", view: "chat" },
  { name: "workspace-board", pattern: "w/:workspace/board", who: "owner", page: "chat", view: "board" },
  { name: "workspace-todo", pattern: "w/:workspace/todo", who: "owner", page: "chat", view: "board" },
  { name: "workspace-leaders", pattern: "w/:workspace/leaders", who: "owner", page: "chat", view: "board" },
  { name: "workspace-trophies", pattern: "w/:workspace/trophies", who: "owner", page: "chat", view: "board" },
  { name: "workspace-history", pattern: "w/:workspace/history", who: "owner", page: "history", view: "page" },
  { name: "workspace-quest", pattern: "w/:workspace/quest/:quest", who: "owner", page: "chat", view: "quest" },
  { name: "workspace-agent", pattern: "w/:workspace/quest/:quest/agent/:thread", who: "owner", page: "chat", view: "quest" },
  { name: "workspace-god", pattern: "w/:workspace/god/:turn", who: "owner", page: "chat", view: "chat" },
  { name: "workspace-setup", pattern: "w/:workspace/setup", who: "owner", page: "setup", view: "page" },
  { name: "servers", pattern: "servers", who: "owner", page: "servers", view: "page" },
  { name: "inbox", pattern: "inbox", who: "owner", page: "inbox", view: "page" },
  { name: "inbox-entry", pattern: "inbox/:entry", who: "owner", page: "inbox", view: "page" },
  { name: "quota", pattern: "quota", who: "owner", page: "quota", view: "page" },
  { name: "skills", pattern: "skills", who: "owner", page: "skills", view: "page" },
  { name: "folder", pattern: "folder", who: "owner", page: "folder", view: "page" },
  { name: "folder-file", pattern: "folder/:file", who: "owner", page: "folder", view: "page" },
  { name: "schedules", pattern: "schedules", who: "owner", page: "schedules", view: "page" },
  { name: "settings", pattern: "settings", who: "both", page: "settings", view: "page" },
  { name: "settings-effects", pattern: "settings/effects", who: "both", page: "effects", view: "page" },
] as const satisfies readonly {
  name: string
  pattern: string
  who: Who
  page: PageKind
  view: ViewKind
}[]

export type RouteDef = (typeof routes)[number]
export type RouteName = RouteDef["name"]

export const routeByName = Object.fromEntries(routes.map(r => [r.name, r])) as Record<RouteName, RouteDef>

export type Route = {
  name: RouteName
  at: "home" | "menu" | "w" | "servers" | "quota" | "inbox" | "skills" | "folder" | "schedules" | "settings"
  id: string
  view: string
  quest: string
  cityKey?: string
  target?: string
  raw?: string
  matched: boolean
}

/** Shared with the eager router so returning to a city does not load the Atlas model. */
export function cityPath(projectId: string, key: string, questId?: string): string {
  const path = `w/${encodeURIComponent(projectId)}/city/${encodeURIComponent(key)}`
  return questId ? `${path}/${encodeURIComponent(questId)}` : path
}

export function citadelPath(projectId: string): string {
  return `w/${encodeURIComponent(projectId)}/citadel`
}

/** Encodes a folder file path so its slashes survive the hash route reader. */
export function folderHref(path?: string): string {
  return path ? `#folder/${encodeURIComponent(path)}` : "#folder"
}

export function canSee(name: RouteName, guest: boolean, member = false, scopedInbox = false): boolean {
  // The God's own folder and its skills library hold things of all Gods, and Schedules, the to-do list and what agents say and change are for the owner alone.
  if (member && ((routeByName[name].page === "inbox" && !scopedInbox) || routeByName[name].page === "folder" || routeByName[name].page === "skills" || routeByName[name].page === "schedules" || name === "workspace-todo" || /-(agent|god)$/.test(name))) return false
  const who = routeByName[name].who as Who
  return who === "both" || (guest ? who === "guest" : who === "owner")
}

/** Replaces `:placeholder` tokens in a route pattern; throws naming the missing placeholder if absent. */
export function fillRoute(pattern: string, values: Record<string, string | undefined>): string {
  return pattern.replace(/:([a-zA-Z0-9_]+)/g, (_, key: string) => {
    const val = values[key]
    if (!val) throw new Error(`Missing made-up value for route placeholder ":${key}" in pattern "${pattern}".`)
    return encodeURIComponent(val)
  })
}

/** Lists placeholder names in a route pattern (e.g. ["workspace", "quest"]). */
export function routePlaceholders(pattern: string): string[] {
  const out: string[] = []
  for (const m of pattern.matchAll(/:([a-zA-Z0-9_]+)/g)) out.push(m[1]!)
  return out
}

/** Converts a table route pattern (without leading slash) to a wouter-compatible path pattern. */
export function routePattern(pattern: string): string {
  return pattern ? `/${pattern}` : "/"
}

const compiledRoutes = routes.map(def => ({
  def,
  compiled: parse(routePattern(def.pattern)),
}))

function matchCompiled(
  { pattern, keys }: { pattern: RegExp; keys: string[] | false },
  path: string,
): Record<string, string> | undefined {
  const result = pattern.exec(path)
  if (!result) return undefined
  const params: Record<string, string> = {}
  if (keys) {
    for (let i = 0; i < keys.length; i++) {
      const val = result[i + 1]
      if (val !== undefined) params[keys[i]!] = val
    }
  }
  return params
}

function decodeSeg(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/** Rooms are a part of their God now. An old link to one leads to the chat, the quests or the settings of the God that has taken it in. */
export function oldLink(hash: string, projects: readonly { id: string; was?: string[] }[]): string | undefined {
  const [at, id = "", view = "", ...rest] = hash.replace(/^#/, "").split("/")
  const p = at === "r" && id ? projects.find(p => p.was?.includes(id)) : undefined
  return p && ["w", p.id, view || "chat", ...rest].filter(Boolean).join("/")
}

/** Parses a URL hash strictly against the `routes` table using wouter's `regexparam` matcher. Unknown addresses fall back to `home` (`matched: false`). */
export function parseRoute(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash
  if (raw === "folder" || raw.startsWith("folder/")) {
    const rest = raw.length > 6 ? raw.slice(7) : ""
    let path = rest
    try { path = decodeURIComponent(rest) } catch {}
    path = path.replace(/^\/+/, "").trim()
    return { name: path ? "folder-file" : "folder", at: "folder", id: path, view: "", quest: "", raw, matched: true }
  }
  const qIdx = raw.indexOf("?")
  const pathPart = qIdx >= 0 ? raw.slice(0, qIdx) : raw
  const queryPart = qIdx >= 0 ? raw.slice(qIdx) : ""
  const trimmed = pathPart.replace(/\/+$/, "")
  if (!trimmed) {
    return { name: "home", at: "home", id: "", view: "", quest: "", raw, matched: true }
  }
  const segs = trimmed.split("/")
  const matchPath = `/${trimmed}`

  // 1. Exact match against the route table patterns via regexparam (wouter's matcher).
  for (const { def, compiled } of compiledRoutes) {
    const params = matchCompiled(compiled, matchPath)
    if (!params) continue
    const head = segs[0]?.toLowerCase()
    if (head === "w") {
      const id = decodeSeg(params.workspace ?? "")
      const view = segs[2]?.toLowerCase() || "atlas"
      const quest = decodeSeg(params.quest ?? params.turn ?? "")
      const target = params.thread !== undefined ? `agent/${params.thread}${queryPart}` : undefined
      return { name: def.name, at: head, id, view, quest, ...(target ? { target } : {}), raw, matched: true }
    }
    if (head === "inbox" || head === "menu" || head === "servers" || head === "quota" || head === "skills" || head === "schedules" || head === "settings") {
      return { name: def.name, at: head, id: decodeSeg(params.entry ?? ""), view: "", quest: "", raw, matched: true }
    }
    return { name: def.name, at: "home", id: "", view: "", quest: "", raw, matched: true }
  }

  // 2. Recognized sub-paths of table routes (message focus, board/leader/trophies jump, history notes, old tavern links, quest target, settings section).
  const [at = "", rawId = "", view = "", rawQuest = "", ...rest] = segs
  if (at === "w" && rawId && view === "city" && rawQuest && rest.length <= 1) {
    return {
      name: "workspace-atlas", at, view, id: decodeSeg(rawId), cityKey: decodeSeg(rawQuest),
      quest: decodeSeg(rest[0] ?? ""), raw, matched: true,
    }
  }
  const id = at === "w" ? decodeSeg(rawId) : rawId
  const quest = at === "w" ? decodeSeg(rawQuest) : rawQuest
  if (at === "w" && id) {
    if (view === "citadel" && segs.length === 3) {
      return { name: "workspace-atlas", at, id, view, quest, raw, matched: true }
    }
    if (view === "chat" && segs.length <= 4) {
      const name = "workspace-chat" as RouteName
      if (name in routeByName) return { name, at, id, view: "chat", quest, raw, matched: true }
    }
    if (["board", "todo", "leaders", "trophies"].includes(view) && segs.length === 4 && quest) {
      const name = `workspace-${view}` as RouteName
      if (name in routeByName) return { name, at, id, view, quest, raw, matched: true }
    }
    if (view === "history" && segs.length === 4 && quest) {
      return { name: "workspace-history", at: "w", id, view: "history", quest, raw, matched: true }
    }
    if (view === "tavern" && segs.length <= 4) {
      const note = segs.length === 4 && quest ? quest : "notes"
      return { name: "workspace-history", at: "w", id, view: "history", quest: note, raw, matched: true }
    }
    // A tab of the settings, and one setting in it.
    if (view === "setup" && quest && rest.length <= 1) return { name: "workspace-setup" as const, at, id, view, quest, ...(rest[0] && { target: rest[0] }), raw, matched: true }
    if (view === "quest" && quest && rest.length > 0) {
      const name = "workspace-quest" as RouteName
      if (name in routeByName) return { name, at, id, view: "quest", quest, target: `${rest.join("/")}${queryPart}`, raw, matched: true }
    }
  }
  if (at === "settings" && segs.length <= 3 && id) {
    return { name: "settings", at: "settings", id, view: "", quest: "", ...(view && { target: view }), raw, matched: true }
  }

  return { name: "home", at: "home", id: "", view: "", quest: "", raw, matched: false }
}

/** Sorts notes newest first, with a deterministic tie-breaker. */
export function sortNotesNewestFirst(entries: readonly Tavern[]): Tavern[] {
  return [...entries].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
}

/** Notes belonging to one quest of a project, newest first. */
export function questNotes(entries: readonly Tavern[], projectId: string, questId: string): Tavern[] {
  return sortNotesNewestFirst(entries.filter(t => t.project === projectId && t.quest === questId))
}

/** Notes of a project that have no quest or whose quest is no longer there, newest first. */
export function historyNotes(
  entries: readonly Tavern[],
  projectId: string,
  quests: readonly Pick<Quest, "id" | "project">[],
): Tavern[] {
  const known = new Set<string>()
  for (const q of quests) {
    if (q.project === projectId) known.add(q.id)
  }
  return sortNotesNewestFirst(entries.filter(t => t.project === projectId && (!t.quest || !known.has(t.quest))))
}

/**
 * Pure resolution from an old Tavern link (`w/ID/tavern`, `w/ID/tavern/NOTE`),
 * a History note link (`w/ID/history/notes`, `w/ID/history/NOTE`), or a search hit
 * to its canonical destination hash (without leading `#`).
 */
export function resolveNoteRoute({
  projectId,
  noteId,
  questId,
  entries,
  quests,
}: {
  projectId: string
  noteId?: string
  questId?: string
  entries: readonly Tavern[]
  quests: readonly Pick<Quest, "id" | "project">[]
}): string {
  if (!noteId || noteId === "notes") return `w/${projectId}/history/notes`

  const note = entries.find(t => t.project === projectId && t.id === noteId)
  const targetQuestId = note?.quest ?? questId

  if (targetQuestId) {
    const q = quests.find(x => x.project === projectId && x.id === targetQuestId)
    if (q) {
      return `w/${q.project}/quest/${q.id}/note/${encodeURIComponent(noteId)}`
    }
  }

  if (note || questId !== undefined) {
    return `w/${projectId}/history/${encodeURIComponent(noteId)}`
  }

  return `w/${projectId}/history/notes`
}

/** Resolves which route name is allowed and openable for the current user and loaded spaces. */
export function resolveRouteName(
  route: Route,
  guest: boolean,
  has: { project: boolean; scopedInbox?: boolean },
  member = false,
): RouteName {
  if (!route.matched || !canSee(route.name, guest, member, has.scopedInbox)) return "home"
  if (route.name.startsWith("workspace-") && !has.project) return "home"
  return route.name
}
