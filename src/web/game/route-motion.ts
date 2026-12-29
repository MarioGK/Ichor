/**
 * Route-level directional motion controller.
 * Resolves semantic destination keys, incoming inner content (never fixed shell
 * chrome, lazy placeholders, or unchanged split-pane siblings), and the visible
 * aria-current navigation indicator, then delegates animation to `view-motion.ts`.
 */
import { useLayoutEffect, useRef, type RefObject } from "react"
import type { Project } from "../../types.ts"
import { moveView, routeDirection } from "../effects/view-motion.ts"
import type { Route, RouteName } from "../routes.ts"
import type { AppPage, AppView } from "../workspace-view.ts"

const LAZY_WAIT_MS = 1200
const HIDDEN_ANCESTOR = '[hidden],[inert],[aria-hidden="true"],[data-hidden="true"],.gk-later'

export type RouteMotionInput = {
  rootRef: RefObject<HTMLElement | null>
  seen: boolean
  pending: boolean
  redirecting: boolean
  waitingNew: boolean
  missing: boolean
  route: Route
  activeRoute: RouteName
  page: AppPage
  view: AppView
  project?: Project
  wide: boolean
}

export type RouteKeyInput = {
  route: Route
  activeRoute: RouteName
  page: AppPage
  view: AppView
  projectId?: string
  missing?: boolean
}

export type RouteTarget = {
  key: string
  content: HTMLElement | null
  selected: HTMLElement | null
  pending: boolean
}

const BOARD_ROUTES = new Set<RouteName>([
  "workspace-board",
  "workspace-todo",
  "workspace-leaders",
  "workspace-trophies",
])

const CHAT_ROUTES = new Set<RouteName>([
  "workspace-home",
  "workspace-chat",
])

/**
 * Semantic destination key for route-level transitions.
 * Within-page route-backed tabs (board/todo/leaders/trophies and quest sub-tabs)
 * and in-page focus targets (chat message, history note) intentionally share a
 * key so local view adapters own those transitions instead of re-animating the page.
 */
export function routeMotionKey({ route, activeRoute, page, projectId, missing }: RouteKeyInput): string {
  if (missing) return `missing:${route.id}`
  if (page === "world") return "world"
  if (activeRoute === "menu") return "menu"

  if (projectId) {
    if (activeRoute === "home" || CHAT_ROUTES.has(activeRoute)) return `w:${projectId}:chat`
    if (BOARD_ROUTES.has(activeRoute)) return `w:${projectId}:board`
    if (activeRoute === "workspace-quest") return `w:${projectId}:quest:${route.quest}`
    if (activeRoute === "workspace-agent") return `w:${projectId}:agent:${route.quest}:${route.target ?? ""}`
    if (activeRoute === "workspace-god") return `w:${projectId}:god:${route.quest}`
    if (activeRoute === "workspace-history") return `w:${projectId}:history`
    if (activeRoute === "workspace-setup") return `w:${projectId}:setup:${route.quest}`
  }

  if (activeRoute === "home") return "empty"
  if (activeRoute === "servers") return "servers"
  if (activeRoute === "inbox" || activeRoute === "inbox-entry") {
    return route.id ? `inbox:${route.id}` : "inbox"
  }
  if (activeRoute === "quota") return "quota"
  if (activeRoute === "skills") return "skills"
  if (activeRoute === "folder" || activeRoute === "folder-file") {
    return route.id ? `folder:${route.id}` : "folder"
  }
  if (activeRoute === "schedules") return "schedules"
  if (activeRoute === "settings") {
    return route.id ? `settings:${route.id}` : "settings"
  }
  if (activeRoute === "settings-effects") return "settings:effects"
  return activeRoute
}

function parseWorkspaceKey(key: string): { id: string; surface: string } | undefined {
  if (!key.startsWith("w:")) return undefined
  const first = key.indexOf(":", 2)
  if (first < 0) return undefined
  const id = key.slice(2, first)
  const rest = key.slice(first + 1)
  const second = rest.indexOf(":")
  return { id, surface: second < 0 ? rest : rest.slice(0, second) }
}

/** True when an element is connected, not inside a hidden/placeholder subtree, and occupies space. */
export function isVisibleElement(el: Element | null | undefined): el is HTMLElement {
  if (!el || typeof (el as HTMLElement).matches !== "function") return false
  const node = el as HTMLElement
  if (node.closest?.(HIDDEN_ANCESTOR)) return false
  if (typeof getComputedStyle === "function") {
    try {
      const style = getComputedStyle(node)
      if (style.display === "none" || style.visibility === "hidden") return false
    } catch {
      // Ignore synthetic nodes in headless tests.
    }
  }
  if (typeof node.getBoundingClientRect === "function") {
    try {
      const r = node.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return false
    } catch {
      // Ignore synthetic nodes without layout rects.
    }
  }
  return true
}

function firstVisible(scope: ParentNode | null | undefined, selectors: readonly string[]): HTMLElement | null {
  if (!scope) return null
  for (const sel of selectors) {
    for (const el of scope.querySelectorAll<HTMLElement>(sel)) {
      if (isVisibleElement(el)) return el
    }
  }
  return null
}

function hasPlaceholder(pane: Element | null): boolean {
  if (!pane) return false
  if (pane.matches?.(".gk-later")) return true
  for (const el of pane.querySelectorAll(".gk-later")) {
    if (typeof getComputedStyle === "function") {
      try {
        if (getComputedStyle(el).display === "none") continue
      } catch {
        // Ignore synthetic nodes.
      }
    }
    return true
  }
  return false
}

function isSettingsTabSwitch(prevKey: string | undefined, nextKey: string): boolean {
  if (!prevKey) return false
  if (prevKey.startsWith("settings") && nextKey.startsWith("settings") && prevKey !== nextKey && nextKey !== "settings:effects" && prevKey !== "settings:effects") {
    return true
  }
  const from = parseWorkspaceKey(prevKey)
  const to = parseWorkspaceKey(nextKey)
  return !!from && !!to && from.id === to.id && from.surface === "setup" && to.surface === "setup" && prevKey !== nextKey
}

/**
 * Resolve the incoming inner content element (never the app shell, rail, phone bar,
 * lazy placeholder, or unchanged split-pane sibling).
 */
export function resolveRouteContent(
  root: ParentNode,
  opts: {
    key: string
    prevKey?: string
    activeRoute: RouteName
    view: AppView
    wide: boolean
  },
): { content: HTMLElement | null; pending: boolean } {
  const main = root.querySelector<HTMLElement>(":scope > main") ?? root.querySelector<HTMLElement>("main")
  const aside = root.querySelector<HTMLElement>(":scope > aside") ?? root.querySelector<HTMLElement>("aside")

  // The board also owns a return from quest detail or Inbox on wide screens.
  if (BOARD_ROUTES.has(opts.activeRoute)) {
    if (!aside || hasPlaceholder(aside)) return { content: null, pending: true }
    const content = firstVisible(aside, [".gb-panel", ".gb-root"])
    return { content, pending: !content }
  }

  // The phone menu replaces main with the rail. Keep its header and footer still.
  if (opts.activeRoute === "menu" && !main) {
    const content = firstVisible(root, [".mn-rail .mn-scroll"])
    return { content, pending: !content }
  }

  if (!main) return { content: null, pending: false }
  if (hasPlaceholder(main)) return { content: null, pending: true }

  let selectors: readonly string[]
  switch (opts.activeRoute) {
    case "workspace-quest":
      selectors = [".gq-scroll", ".gq-page", ":scope > :not(.gk-later)"]
      break
    case "workspace-agent":
    case "workspace-god":
      selectors = [":scope > :not(.gk-later)"]
      break
    case "settings-effects":
      selectors = [".fx-page"]
      break
    case "settings":
    case "workspace-setup":
      selectors = [".st-main", ".st-side", ".st-page", ":scope > :not(.gk-later)"]
      break
    case "inbox":
    case "inbox-entry":
      selectors = [".ib-body", ".ib-page", ":scope > :not(.gk-later)"]
      break
    case "workspace-history":
      selectors = [".ghist-column", ":scope > :not(.gk-later)"]
      break
    case "quota":
      selectors = [".qf-page", ":scope > :not(.gk-later)"]
      break
    case "skills":
      selectors = [".sk-shell", ":scope > :not(.gk-later)"]
      break
    case "folder":
    case "folder-file":
      selectors = [".folder-column", ":scope > :not(.gk-later)"]
      break
    case "workspace-home":
    case "workspace-chat":
      selectors = [".gchat-stream"]
      break
    case "home":
      selectors = [".gchat-stream", ".wd-body", ":scope > :not(.gk-later)"]
      break
    default:
      selectors = [":scope > :not(.gk-later)"]
      break
  }

  const content = firstVisible(main, selectors)
  return { content, pending: !content && opts.view !== "menu" }
}

/** Resolve the committed, visible `aria-current="page"` navigation indicator. */
export function resolveSelectedNav(
  root: ParentNode,
  opts: { wide: boolean; activeRoute: RouteName; prevKey?: string; key: string },
): HTMLElement | null {
  const settingsTab = isSettingsTabSwitch(opts.prevKey, opts.key)
  if (settingsTab) {
    const tab = firstVisible(root, ['.st-side [aria-current="page"]', '.st-tab[aria-current="page"]'])
    if (tab) return tab
  }

  if (!opts.wide) {
    const phone = firstVisible(root, ['.mn-phonebar [aria-current="page"]', '.tabbar [aria-current="page"]'])
    if (phone) return phone
    return firstVisible(root, ['.mn-rail [aria-current="page"]', '.rail [aria-current="page"]'])
  }

  const rail = firstVisible(root, ['.mn-rail [aria-current="page"]', '.rail [aria-current="page"]'])
  if (rail) return rail
  return firstVisible(root, ['[aria-current="page"]'])
}

/** Full target resolution helper used by both `useRouteMotion` and regression tests. */
export function resolveRouteTarget(
  root: ParentNode,
  input: RouteKeyInput & { wide: boolean; prevKey?: string },
): RouteTarget {
  const key = routeMotionKey(input)
  const { content, pending } = resolveRouteContent(root, {
    key,
    prevKey: input.prevKey,
    activeRoute: input.activeRoute,
    view: input.view,
    wide: input.wide,
  })
  const selected = resolveSelectedNav(root, {
    wide: input.wide,
    activeRoute: input.activeRoute,
    prevKey: input.prevKey,
    key,
  })
  return { key, content, selected, pending }
}

/**
 * Triggers directional route motion when the committed, visible destination changes.
 * Skips initial load, redirects, pending/deferred commits, same-destination taps,
 * live refreshes, local-only tab/filter changes, and placeholder-only renders.
 */
export function useRouteMotion({
  rootRef,
  seen,
  pending,
  redirecting,
  waitingNew,
  missing,
  route,
  activeRoute,
  page,
  view,
  project,
  wide,
}: RouteMotionInput) {
  const stateRef = useRef<{ initialized: boolean; key?: string; raw: string }>({
    initialized: false,
    key: undefined,
    raw: "",
  })

  const key = routeMotionKey({ route, activeRoute, page, view, projectId: project?.id, missing })
  const raw = route.raw ?? ""

  useLayoutEffect(() => {
    if (!seen || waitingNew || redirecting || pending) return

    const prev = stateRef.current
    if (!prev.initialized) {
      prev.initialized = true
      prev.key = key
      prev.raw = raw
      return
    }

    if (prev.key === key) {
      prev.raw = raw
      return
    }

    const previousKey = prev.key
    const previousRaw = prev.raw
    prev.key = key
    prev.raw = raw

    if (typeof document !== "undefined" && document.hidden) return
    const root = rootRef.current
    if (!root) return

    const direction = routeDirection(previousRaw, raw)
    const dispatch = (target: RouteTarget) => {
      if (!target.content) return
      moveView({
        scope: "route",
        key: target.key,
        content: target.content,
        selected: target.selected,
        direction,
      })
    }

    const initial = resolveRouteTarget(root, {
      route,
      activeRoute,
      page,
      view,
      projectId: project?.id,
      missing,
      wide,
      prevKey: previousKey,
    })

    if (!initial.pending && initial.content) {
      dispatch(initial)
      return
    }

    if (typeof MutationObserver !== "function") return

    let done = false
    let loader: Element | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      if (done) return
      done = true
      observer.disconnect()
      document.removeEventListener("visibilitychange", stop)
      if (timer !== undefined) clearTimeout(timer)
    }

    const observer = new MutationObserver(() => {
      if (done || loader?.isConnected) return
      const next = resolveRouteTarget(root, {
        route,
        activeRoute,
        page,
        view,
        projectId: project?.id,
        missing,
        wide,
        prevKey: previousKey,
      })
      if (!next.pending && next.content) {
        stop()
        dispatch(next)
      } else if (loader) stop()
    })

    observer.observe(root, { childList: true, subtree: true })
    document.addEventListener("visibilitychange", stop)
    timer = setTimeout(() => {
      // Ordinary missing targets expire. On a slow connection, wait only for
      // the active pane's loading indicator to be replaced, never an error
      // screen, the unchanged split pane or a later unrelated live update.
      const pane = BOARD_ROUTES.has(activeRoute) ? "aside" : "main"
      const loading = '.gk-later[role="status"]'
      loader = root.querySelector(`:scope > ${pane}${loading}, :scope > ${pane} ${loading}`)
      if (!loader) stop()
    }, LAZY_WAIT_MS)
    return stop
  }, [seen, pending, redirecting, waitingNew, key, raw, activeRoute, page, view, project?.id, missing, wide])
}
