/** Pure route resolution for Atlas, Chat, Board, QuestPage, and Escape/back navigation. */
import type { Project, Room } from "../../types.ts"
import type { Route } from "../ui.tsx"

export type AppPage = "servers" | "folder" | "settings" | "setup" | "history" | "world" | "chat"
export type AppView = "menu" | "page" | "quest" | "board" | "atlas" | "chat"

export type ResolvedView = {
  id?: string
  page: AppPage
  base: string
  questOpen: boolean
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
  project,
  room,
  lastViews,
  world,
}: {
  route: Route
  seen: boolean
  guest: boolean
  project?: Project
  room?: Room
  lastViews: Map<string, string>
  /** The home page shows every God when there is more than one. */
  world?: boolean
}): ResolvedView {
  const id = room?.id ?? project?.id
  const page: AppPage = route.at === "servers" && !guest ? "servers"
    : route.at === "folder" && !guest ? "folder"
    : route.at === "home" && world && !guest ? "world"
    : route.at === "settings" ? "settings"
    : route.view === "setup" && id ? "setup"
    : route.at === "w" && route.view === "history" && !guest && project ? "history"
    : "chat"
  const base = room ? `r/${room.id}` : project ? `w/${project.id}` : ""

  if (seen && base) {
    if (route.at === "home" && page !== "world") {
      lastViews.set(base, room ? "chat" : "atlas")
    } else if ((route.at === "w" || route.at === "r") && route.id === id && route.view !== "quest" && route.view !== "setup" && route.view !== "god") {
      lastViews.set(base, route.view || (room ? "chat" : "atlas"))
    }
  }

  const questOpen = seen && !guest && route.view === "quest" && !!(project || room)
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

  const atlas = !guest && !!project && !room && page === "chat" && !questOpen && (route.view === "" || route.view === "atlas")
  const view: AppView = route.at === "menu" ? "menu"
    : page !== "chat" ? "page"
    : questOpen ? "quest"
    : ["board", "leaders", "tavern", "trophies"].includes(route.view) ? "board"
    : atlas ? "atlas"
    : "chat"

  return {
    id,
    page,
    base,
    questOpen,
    atlas,
    view,
    showAtlas: view === "atlas",
    showBoard: page === "chat" && !!(project || room) && !atlas && !questOpen,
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
