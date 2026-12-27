/** Pure route resolution for Atlas, Chat, Board, QuestPage, and Escape/back navigation. */
import type { Project } from "../../types.ts"
import { cityPath, resolveRouteName, routeByName, type PageKind, type Route, type RouteName, type ViewKind } from "../routes.ts"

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
  member, scopedInbox,
  project,
  lastViews,
  world,
}: {
  route: Route
  seen: boolean
  guest: boolean
  /** Somebody who belongs to some Gods: the pages of the owner, without the God's folder. */
  member?: boolean
  scopedInbox?: boolean
  project?: Project
  lastViews: Map<string, string>
  /** The home page shows every God when there is more than one. */
  world?: boolean
}): ResolvedView {
  const id = project?.id
  const activeRoute = resolveRouteName(route, guest, { project: !!project, scopedInbox }, member)
  const def = routeByName[activeRoute]
  // The home page shows every God when there is more than one.
  const page: AppPage = route.at === "home" && activeRoute === "home" && world && !guest ? "world" : def.page
  const base = project ? `w/${project.id}` : ""

  if (seen && base) {
    if (route.at === "home" && page !== "world") {
      lastViews.set(base, "atlas")
    } else if (route.at === "w" && route.id === id && route.view !== "quest" && route.view !== "setup" && route.view !== "god") {
      if (route.view === "citadel") {
        if (activeRoute === "workspace-atlas") lastViews.set(base, "atlas")
      } else if (route.view !== "city") lastViews.set(base, route.view || "atlas")
      else if (activeRoute === "workspace-atlas" && route.cityKey) {
        lastViews.set(base, cityPath(route.id, route.cityKey, route.quest))
      }
    }
  }

  const questOpen = seen && activeRoute === "workspace-quest"
  const agentOpen = seen && activeRoute === "workspace-agent"
  const godOpen = seen && activeRoute === "workspace-god"
  const prevView = base ? lastViews.get(base) : undefined
  const city = questOpen && prevView?.startsWith(`w/${encodeURIComponent(route.id)}/city/`) ? prevView : undefined
  const backTo = city ?? (prevView === "board" || prevView === "todo" || prevView === "leaders" || prevView === "trophies" || prevView === "history" || prevView === "chat"
    ? `${base}/${prevView}`
    : base)
  const backLabel = city ? "Back to the city"
    : prevView === "board" ? "Back to the quest board"
    : prevView === "todo" ? "Back to To-do"
    : prevView === "leaders" ? "Back to the Heroes"
    : prevView === "trophies" ? "Back to the Trophy hall"
    : prevView === "history" ? "Back to History"
    : prevView === "chat" ? "Back to the God"
    : "Back to the map"
  const backShort = city ? "City"
    : prevView === "board" ? "Board"
    : prevView === "todo" ? "To-do"
    : prevView === "leaders" ? "Heroes"
    : prevView === "trophies" ? "Trophies"
    : prevView === "history" ? "History"
    : prevView === "chat" ? "God"
    : "Map"

  const atlas = !guest && !!project && page === "chat" && (activeRoute === "workspace-atlas" || activeRoute === "home" || activeRoute === "menu")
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
    showBoard: page === "chat" && !!project && !atlas && !questOpen && !agentOpen && !godOpen,
    backTo,
    backLabel,
    backShort,
  }
}

/** Target hash when pressing Escape outside text inputs. */
export function escapeTarget(route: Route, questOpen: boolean, backTo: string): string | undefined {
  if (questOpen) return backTo
  if (route.at === "folder") return route.id ? "folder" : ""
  // From a tab of the settings to their list, and from there away.
  if (route.view === "setup" && route.quest) return `w/${route.id}/setup`
  if (route.at === "settings" && route.id) return "settings"
  if (route.at === "w") {
    if (route.view === "city" || route.view === "citadel") return `w/${encodeURIComponent(route.id)}`
    if (route.view && route.view !== "atlas") return `w/${route.id}`
    return undefined
  }
  if (route.at === "inbox" || route.at === "servers" || route.at === "quota" || route.at === "skills" || route.at === "schedules" || route.at === "settings") return ""
  return undefined
}
