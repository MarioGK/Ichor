/** Single table of all routed pages in Ichor, free of React and of the DOM. */

export type Who = "owner" | "guest" | "both"
export type PageKind = "chat" | "servers" | "folder" | "settings" | "setup" | "history" | "world" | "effects"
export type ViewKind = "chat" | "atlas" | "menu" | "board" | "quest" | "page"

export const routes = [
  { name: "home", pattern: "", who: "both", page: "chat", view: "chat" },
  { name: "menu", pattern: "menu", who: "both", page: "chat", view: "menu" },
  { name: "workspace-atlas", pattern: "w/:workspace", who: "owner", page: "chat", view: "atlas" },
  { name: "workspace-chat", pattern: "w/:workspace/chat", who: "owner", page: "chat", view: "chat" },
  { name: "workspace-board", pattern: "w/:workspace/board", who: "owner", page: "chat", view: "board" },
  { name: "workspace-leaders", pattern: "w/:workspace/leaders", who: "owner", page: "chat", view: "board" },
  { name: "workspace-tavern", pattern: "w/:workspace/tavern", who: "owner", page: "chat", view: "board" },
  { name: "workspace-trophies", pattern: "w/:workspace/trophies", who: "owner", page: "chat", view: "board" },
  { name: "workspace-history", pattern: "w/:workspace/history", who: "owner", page: "history", view: "page" },
  { name: "workspace-quest", pattern: "w/:workspace/quest/:quest", who: "owner", page: "chat", view: "quest" },
  { name: "workspace-setup", pattern: "w/:workspace/setup", who: "owner", page: "setup", view: "page" },
  { name: "room-chat", pattern: "r/:room", who: "both", page: "chat", view: "chat" },
  { name: "room-board", pattern: "r/:room/board", who: "both", page: "chat", view: "board" },
  { name: "room-quest", pattern: "r/:room/quest/:quest", who: "owner", page: "chat", view: "quest" },
  { name: "room-setup", pattern: "r/:room/setup", who: "both", page: "setup", view: "page" },
  { name: "servers", pattern: "servers", who: "owner", page: "servers", view: "page" },
  { name: "folder", pattern: "folder", who: "owner", page: "folder", view: "page" },
  { name: "folder-file", pattern: "folder/:file", who: "owner", page: "folder", view: "page" },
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
  at: "home" | "menu" | "w" | "r" | "servers" | "folder" | "settings"
  id: string
  view: string
  quest: string
  target?: string
  matched: boolean
}

/** Encodes a folder file path so its slashes survive the hash route reader. */
export function folderHref(path?: string): string {
  return path ? `#folder/${encodeURIComponent(path)}` : "#folder"
}

export function canSee(name: RouteName, guest: boolean, member = false): boolean {
  // The God's own folder holds things of all Gods.
  if (member && routeByName[name].page === "folder") return false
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

function matchPattern(pattern: string, segs: string[]): Record<string, string> | undefined {
  if (!pattern) return segs.length === 0 ? {} : undefined
  const parts = pattern.split("/")
  if (segs.length !== parts.length) return undefined
  const params: Record<string, string> = {}
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!, s = segs[i]!
    if (p.startsWith(":")) {
      if (!s) return undefined
      params[p.slice(1)] = s
    } else if (p !== s) {
      return undefined
    }
  }
  return params
}

/** Parses a URL hash strictly against the `routes` table. Unknown addresses fall back to `home` (`matched: false`). */
export function parseRoute(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash
  if (raw === "folder" || raw.startsWith("folder/")) {
    const rest = raw.length > 6 ? raw.slice(7) : ""
    let path = rest
    try { path = decodeURIComponent(rest) } catch {}
    path = path.replace(/^\/+/, "").trim()
    return { name: path ? "folder-file" : "folder", at: "folder", id: path, view: "", quest: "", matched: true }
  }
  const trimmed = raw.replace(/\/+$/, "")
  if (!trimmed) {
    return { name: "home", at: "home", id: "", view: "", quest: "", matched: true }
  }
  const segs = trimmed.split("/")

  // 1. Exact match against the route table patterns.
  for (const def of routes) {
    const params = matchPattern(def.pattern, segs)
    if (!params) continue
    const head = segs[0]
    if (head === "w" || head === "r") {
      const id = params.workspace ?? params.room ?? ""
      const view = segs[2] || (head === "w" ? "atlas" : "chat")
      const quest = params.quest ?? ""
      return { name: def.name, at: head, id, view, quest, matched: true }
    }
    if (head === "menu" || head === "servers" || head === "settings") {
      return { name: def.name, at: head, id: "", view: "", quest: "", matched: true }
    }
    return { name: def.name, at: "home", id: "", view: "", quest: "", matched: true }
  }

  // 2. Recognized sub-paths of table routes (message focus, board/leader/tavern jump, quest target, settings section).
  const [at = "", id = "", view = "", quest = "", ...rest] = segs
  if ((at === "w" || at === "r") && id) {
    const space = at === "w" ? "workspace" : "room"
    if (view === "chat" && segs.length <= 4) {
      const name = `${space}-chat` as RouteName
      if (name in routeByName) return { name, at, id, view: "chat", quest, matched: true }
    }
    if ((view === "board" || (at === "w" && (view === "leaders" || view === "tavern" || view === "trophies"))) && segs.length === 4 && quest) {
      const name = `${space}-${view}` as RouteName
      if (name in routeByName) return { name, at, id, view, quest, matched: true }
    }
    // A tab of the settings, and one setting in it.
    if (view === "setup" && quest && rest.length <= 1) return { name: `${space}-setup` as RouteName, at, id, view, quest, ...(rest[0] && { target: rest[0] }), matched: true }
    if (view === "quest" && quest && rest.length > 0) {
      const name = `${space}-quest` as RouteName
      if (name in routeByName) return { name, at, id, view: "quest", quest, target: rest.join("/"), matched: true }
    }
  }
  if (at === "settings" && segs.length <= 3 && id) {
    return { name: "settings", at: "settings", id, view: "", quest: "", ...(view && { target: view }), matched: true }
  }

  return { name: "home", at: "home", id: "", view: "", quest: "", matched: false }
}

/** Resolves which route name is allowed and openable for the current user and loaded spaces. */
export function resolveRouteName(
  route: Route,
  guest: boolean,
  has: { project: boolean; room: boolean },
  member = false,
): RouteName {
  if (!route.matched || !canSee(route.name, guest, member)) return "home"
  if (route.name.startsWith("workspace-") && !has.project) return "home"
  if (route.name.startsWith("room-") && !has.room) return "home"
  return route.name
}
