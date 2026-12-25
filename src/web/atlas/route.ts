/** Pure route resolution for Atlas, Chat, Board, QuestPage, and Escape/back navigation. */
import type { Project, Room } from "../../types.ts"
import { resolveRouteName, routeByName, type PageKind, type Route, type RouteName, type ViewKind } from "../routes.ts"

export type AppPage = PageKind
export type AppView = ViewKind

export type ResolvedView = {
  id?: string
  activeRoute: RouteName
  page: AppPage
  base: string
  questOpen: boolean
  agentOpen: boolean
  godOpen: boolean
  atlas: boolean
  view: AppView
  showAtlas: boolean
  showBoard: boolean
  backTo: string
  backLabel: string
  backShort: string
}

export function resolveView({
  route,
  seen,
  guest,
  member,
  project,
  room,
  lastViews,
  world,
}: {
  route: Route
  seen: boolean
  guest: boolean
  /** Somebody who belongs to some Gods: the pages of the owner, without the God's folder. */
  member?: boolean
  project?: Project
  room?: Room
  lastViews: Map<string, string>
  /** The home page shows every God when there is more than one. */
  world?: boolean
}): ResolvedView {
  const id = room?.id ?? project?.id
  const activeRoute = resolveRouteName(route, guest, { project: !!project, room: !!room }, member)
  const def = routeByName[activeRoute]
  // The home page shows every God when there is more than one.
  const page: AppPage = route.at === "home" && activeRoute === "home" && world && !guest ? "world" : def.page
  const base = room ? `r/${room.id}` : project ? `w/${project.id}` : ""

  if (seen && base) {
    if (route.at === "home" && page !== "world") {
      lastViews.set(base, room ? "chat" : "atlas")
    } else if ((route.at === "w" || route.at === "r") && route.id === id && route.view !== "quest" && route.view !== "setup" && route.view !== "god") {
      lastViews.set(base, route.view || (room ? "chat" : "atlas"))
    }
  }

  const questOpen = seen && (activeRoute === "workspace-quest" || activeRoute === "room-quest")
  const agentOpen = seen && (activeRoute === "workspace-agent" || activeRoute === "room-agent")
  const godOpen = seen && activeRoute === "workspace-god"
  const prevView = base ? lastViews.get(base) : undefined
  const backTo = prevView === "board" || prevView === "leaders" || prevView === "tavern" || prevView === "trophies" || prevView === "history" || (!room && prevView === "chat")
    ? `${base}/${prevView}`
    : base
  const backLabel = prevView === "board" ? "Back to the quest board"
    : prevView === "leaders" ? "Back to the Heroes"
    : prevView === "trophies" ? "Back to the Trophy hall"
    : prevView === "tavern" ? "Back to the tavern"
    : prevView === "history" ? "Back to History"
    : room ? "Back to the room"
    : prevView === "chat" ? "Back to the God"
    : "Back to the map"
  const backShort = prevView === "board" ? "Board"
    : prevView === "leaders" ? "Heroes"
    : prevView === "trophies" ? "Trophies"
    : prevView === "tavern" ? "Tavern"
    : prevView === "history" ? "History"
    : room ? "Room"
    : prevView === "chat" ? "God"
    : "Map"

  const atlas = !guest && !!project && !room && page === "chat" && (activeRoute === "workspace-atlas" || activeRoute === "home" || activeRoute === "menu")
  const view: AppView = activeRoute === "menu" ? "menu"
    : page !== "chat" ? "page"
    : def.view === "quest" && !questOpen && !agentOpen ? "chat"
    : activeRoute === "home" && atlas ? "atlas"
    : def.view

  return {
    id,
    activeRoute,
    page,
    base,
    questOpen,
    agentOpen,
    godOpen,
    atlas,
    view,
    showAtlas: view === "atlas",
    showBoard: page === "chat" && !!(project || room) && !atlas && !questOpen && !agentOpen && !godOpen,
    backTo,
    backLabel,
    backShort,
  }
}

/** Target hash when pressing Escape outside text inputs. */
export function escapeTarget(route: Route, questOpen: boolean, backTo: string): string | undefined {
  if (questOpen) return backTo
  if (route.at === "folder") return route.id ? "folder" : ""
  if (route.at === "w" || route.at === "r") {
    const homeView = route.at === "w" ? "atlas" : "chat"
    if (route.view && route.view !== homeView) return `${route.at}/${route.id}`
    return undefined
  }
  if (route.at === "servers" || route.at === "settings") return ""
  return undefined
}
