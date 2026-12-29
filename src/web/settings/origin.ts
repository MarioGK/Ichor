import { isOwner } from "../../rights.ts"
import { liveSnapshot } from "../live.ts"
import { parseRoute, type Route } from "../routes.ts"

type Destination = "folder" | "skills" | "schedules"
type Origin = {
  account: string | null
  workspace?: string
  destination?: Destination
  back?: string
  local?: string
}

const settings = (route: Route) => route.at === "settings" || route.name === "workspace-setup"
function destinationOf(path: string): Destination | undefined {
  const head = path.split(/[/?]/, 1)[0]
  if (head === "folder" || head === "skills" || head === "schedules") return head
}

const accessible = (id: string) => liveSnapshot().project.some(p => p.id === id && !p.archived)

function current(): Origin | undefined {
  const live = liveSnapshot()
  if (!live.seen || !isOwner(live.me) || typeof history === "undefined") return
  const origin: Origin | undefined = history.state?.ichorSettings
  if (origin && origin.account === (live.me?.id ?? null)) return origin
}

export function settingsEntry(previous: string, to: string, replace: boolean) {
  const state = replace ? { ...history.state } : {}
  delete state.ichorSettings
  delete state.ichorVisit
  const live = liveSnapshot()
  if (!live.seen || !isOwner(live.me)) return state

  const from = parseRoute(previous), next = parseRoute(to), prior = current()
  const destination = destinationOf(to)
  const account = live.me?.id ?? null
  const workspace = from.at === "w" ? from.id : prior?.workspace
  if (next.at === "menu" || settings(next)) {
    const id = next.at === "w" ? next.id
      : from.at === "w" || from.at === "menu" || settings(from) || prior?.back === to ? workspace : undefined
    if (id) state.ichorSettings = { account, workspace: id }
  } else if (destination) {
    const origin: Origin | undefined = settings(from) ? { account, workspace, destination, back: previous }
      : destinationOf(previous) === destination && prior?.destination === destination ? prior : undefined
    const local = [next, from].find(r => r.at === "folder" && r.id.startsWith("local/"))?.id.slice(6)
    if (destination === "folder" && local) {
      state.ichorSettings = { ...origin, account, destination, local }
    } else if (origin) state.ichorSettings = origin
  }
  return state
}

export function settingsWorkspace(): string | undefined {
  const id = current()?.workspace
  return id && accessible(id) ? id : undefined
}

function launch(destination: Destination) {
  const origin = current()
  if (origin?.destination !== destination || typeof origin.back !== "string") return
  const route = parseRoute(origin.back)
  if (route.matched && settings(route) && (route.at !== "w" || route.id === origin.workspace)) return origin
}

export function scheduleWorkspace() {
  const origin = launch("schedules")
  if (!origin) return
  return settingsWorkspace() ?? origin.workspace
}

export function settingsReturn(destination: Destination): string | undefined {
  const origin = launch(destination)
  if (origin?.workspace && !accessible(origin.workspace)) return
  return origin?.back
}

export function folderWorkspace(): string | null | undefined {
  const origin = current()
  const id = origin?.local ?? origin?.workspace
  return id ? accessible(id) ? id : null : undefined
}
