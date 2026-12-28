/** Pure route resolution for Chat, Board, QuestPage, and Escape/back navigation. */
import type { Project } from "../types.ts"
import { canSee, resolveRouteName, routeByName, type PageKind, type Route, type RouteName, type ViewKind } from "./routes.ts"

/** An explicit inaccessible workspace never falls through to the last one. */
export function chooseWorkspace(projects: readonly Project[], guest: boolean, route: Route, last: string) {
  if (guest) return
  if (route.at === "w") return projects.find(p => p.id === route.id)
  const active = projects.filter(p => !p.archived)
  return active.find(p => `w/${p.id}` === last) ?? active.sort((a, b) => a.name.localeCompare(b.name))[0]
}

/** A wide board shares its screen with chat. A God turn occupies the main pane on its own. */
export function showsChat(view: AppView, godOpen: boolean, wide: boolean) {
  return !godOpen && (view === "chat" || (view === "board" && wide))
}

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
  view: AppView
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
  const activeRoute = resolveRouteName(route, guest, { project: !!project && project.id === route.id, scopedInbox }, member)
  const def = routeByName[activeRoute]
  // The home page shows every God when there is more than one.
  const page: AppPage = route.at === "home" && activeRoute === "home" && world && !guest ? "world" : def.page
  const base = project ? `w/${encodeURIComponent(project.id)}` : ""

  if (seen && base && activeRoute === route.name) {
    if (route.at === "home" && page !== "world") {
      lastViews.set(base, "chat")
    } else if (route.at === "w" && route.id === id && route.view !== "quest" && route.view !== "setup" && route.view !== "god") {
      lastViews.set(base, route.view || "chat")
    }
  }

  const questOpen = seen && activeRoute === "workspace-quest"
  const agentOpen = seen && activeRoute === "workspace-agent"
  const godOpen = seen && activeRoute === "workspace-god"
  const saved = base ? lastViews.get(base) : undefined
  const prevView = saved === "todo" && !canSee("workspace-todo", guest, member) ? undefined : saved
  const backTo = prevView === "board" || prevView === "todo" || prevView === "leaders" || prevView === "trophies" || prevView === "history"
    ? `${base}/${prevView}`
    : base ? `${base}/chat` : ""
  const backLabel = prevView === "board" ? "Back to the quest board"
    : prevView === "todo" ? "Back to To-do"
    : prevView === "leaders" ? "Back to the Heroes"
    : prevView === "trophies" ? "Back to the Trophy hall"
    : prevView === "history" ? "Back to History"
    : "Back to the God"
  const backShort = prevView === "board" ? "Board"
    : prevView === "todo" ? "To-do"
    : prevView === "leaders" ? "Heroes"
    : prevView === "trophies" ? "Trophies"
    : prevView === "history" ? "History"
    : "God"

  const view: AppView = activeRoute === "menu" ? "menu"
    : page !== "chat" ? "page"
    : def.view === "quest" && !questOpen && !agentOpen ? "chat"
    : def.view

  return {
    id,
    activeRoute,
    page,
    base,
    questOpen,
    agentOpen,
    godOpen,
    view,
    showBoard: page === "chat" && !!project && !guest && view !== "menu" && !questOpen && !agentOpen && !godOpen,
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
  if (route.view === "setup" && route.quest) return `w/${encodeURIComponent(route.id)}/setup`
  if (route.at === "settings" && route.id) return "settings"
  if (route.at === "w" && (route.view !== "chat" || route.quest)) return `w/${encodeURIComponent(route.id)}/chat`
  if (route.at === "inbox" || route.name === "agents-overview" || route.at === "servers" || route.at === "quota" || route.at === "skills" || route.at === "schedules" || route.at === "settings") return ""
  return undefined
}
