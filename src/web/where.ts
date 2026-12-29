import { createElement, useSyncExternalStore } from "react"
import { Router, type BaseLocationHook, type RouterProps } from "wouter"
import { isPage, within, words, workspaceDestination } from "../address.ts"
import { emitJump } from "./game/search-state.ts"
import { settingsEntry } from "./settings/origin.ts"
import { routeSound } from "./effects/feel.ts"
import { recordTraversal } from "./effects/route-direction.ts"
import { liveSnapshot, onLive } from "./live.ts"
export { routeDirection } from "./effects/route-direction.ts"

const browser = typeof document !== "undefined" && typeof location !== "undefined" && typeof history !== "undefined"
let at = "", from: string | undefined, sure = false
let told = browser ? location.href : ""

const entryIndex = () => typeof window === "undefined" ? undefined : (window as Window & { navigation?: { currentEntry?: { index: number } } }).navigation?.currentEntry?.index
const position = () => entryIndex() ?? (Number.isSafeInteger(history.state?.ichorPosition) ? history.state.ichorPosition as number : undefined)
let cursor = browser ? position() ?? 0 : 0

function writeAddress(url: string, instead: boolean, entry: Record<string, unknown>) {
  const native = entryIndex() !== undefined
  const state = history.state
  const plain = state == null || Object.getPrototypeOf(state) === Object.prototype
  if (!native && !instead && plain && position() === undefined) {
    try { history.replaceState({ ...state, ichorPosition: cursor }, "") } catch {}
  }
  if (!native) entry.ichorPosition = instead ? cursor : cursor + 1
  if (instead) history.replaceState(plain ? entry : state, "", url)
  else history.pushState(Object.keys(entry).length ? entry : null, "", url)
  cursor = position() ?? cursor
  recordTraversal("", "", 0)
}

export function innerOf(address: string): string {
  const live = liveSnapshot()
  return within(address, live.project, live.quest).to
}

export function where(): string {
  if (!browser || (sure && from === location.href)) return at
  from = location.href
  const cut = from.indexOf("#")
  const live = liveSnapshot()
  const read = within(cut >= 0 ? from.slice(cut) : location.pathname + location.search, live.project, live.quest)
  sure = live.seen && read.found
  return at = read.to
}

const inWords = (to: string) => words(to, liveSnapshot().project, liveSnapshot().quest)
function tidy(notify = false) {
  if (!liveSnapshot().seen) return
  const beforeAt = at
  const to = where(), url = to ? inWords(to) : "/"
  const changed = to !== beforeAt
  if (!sure || !url || (!location.href.includes("#") && (location.pathname + location.search === url || (!to && location.pathname === "/")))) {
    if (notify && changed) tell()
    return
  }
  const before = location.href
  try { history.replaceState(history.state, "", url) } catch { if (notify && changed) tell(); return }
  from = location.href
  if (told === before) told = from
  if (notify && changed) tell()
}
const tell = () => dispatchEvent(new HashChangeEvent("hashchange"))

export function go(to: string, instead = false) {
  to = to.replace(/^#/, "")
  const live = liveSnapshot()
  to = workspaceDestination(to, live.project, live.quest) ?? to
  const previous = where()
  if (to === previous && sure) return tidy()
  const spokenUrl = to ? inWords(to) : "/"
  const url = spokenUrl ?? `/#${to}`
  writeAddress(url, instead, settingsEntry(previous, to, instead))
  if (!instead) routeSound(previous, to)
  at = to; from = location.href; sure = live.seen && Boolean(spokenUrl)
  tell()
}

export function goAddress(address: string, instead = false): boolean {
  if (!browser) return false
  const trimmed = address.trim()
  const live = liveSnapshot()
  const read = within(trimmed, live.project, live.quest)
  const previous = where()
  const previousHref = location.href
  if (live.seen && read.found) {
    const same = read.to === previous && sure
    go(read.to, instead)
    return same
  }
  const dest = trimmed.startsWith("#")
    ? (trimmed === "#" ? "/" : `/${trimmed}`)
    : trimmed.startsWith("/")
      ? trimmed
      : trimmed ? `/#${trimmed}` : "/"
  const resolvedHref = new URL(dest, location.origin).href
  if (resolvedHref === previousHref && read.to === previous) {
    return true
  }
  writeAddress(dest, instead, settingsEntry(previous, read.to, instead))
  if (!instead) routeSound(previous, read.to)
  at = read.to
  from = location.href
  sure = false
  tell()
  return false
}

export const onWhere = (f: () => void) => (addEventListener("hashchange", f), () => removeEventListener("hashchange", f))

const INNER_PAGES = new Set(["menu", "servers", "inbox", "quota", "skills", "folder", "schedules", "settings"])

const currentPath = (): string => {
  const raw = where()
  const q = raw.indexOf("?")
  const path = q >= 0 ? raw.slice(0, q) : raw
  return path ? (path.startsWith("/") ? path : `/${path}`) : "/"
}

const currentSearch = (): string => {
  const raw = where()
  const q = raw.indexOf("?")
  return q >= 0 ? raw.slice(q) : ""
}

const subscribeTo = (read: () => string) => (cb: () => void) => {
  if (!browser) return () => {}
  let last = read()
  const check = () => {
    const next = read()
    if (next !== last) {
      last = next
      cb()
    }
  }
  const offWhere = onWhere(check)
  const offLive = onLive(check)
  return () => { offWhere(); offLive() }
}

const subscribePath = subscribeTo(currentPath)
const subscribeSearch = subscribeTo(currentSearch)

const navigate = (to: string, opts?: { replace?: boolean; state?: unknown; transition?: boolean }) => {
  const target = to.startsWith("#") ? to.slice(1) : to
  if (!target || target === "/") {
    go("", !!opts?.replace)
    return
  }
  const q = target.indexOf("?")
  const pathOnly = q >= 0 ? target.slice(0, q) : target
  const queryOnly = q >= 0 ? target.slice(q) : ""
  const clean = pathOnly.replace(/^\/+/, "")
  const first = clean.split("/")[0] ?? ""
  const resolved = first === "w" || first === "r" || INNER_PAGES.has(first) || !pathOnly.startsWith("/")
    ? clean + queryOnly
    : innerOf(pathOnly) + queryOnly
  go(resolved, !!opts?.replace)
}

export const useIchorSearch = ({ ssrSearch = "" }: { ssrSearch?: string } = {}): string =>
  useSyncExternalStore(subscribeSearch, currentSearch, () => ssrSearch)

export const useIchorLocation: BaseLocationHook = Object.assign(
  ({ ssrPath = "/" }: { ssrPath?: string } = {}): [string, typeof navigate] => [
    useSyncExternalStore(subscribePath, currentPath, () => ssrPath),
    navigate,
  ],
  {
    searchHook: useIchorSearch,
    hrefs: (href: string): string => {
      if (!href || href === "/" || href === "#") return "/"
      const innerPath = href.startsWith("#") ? href.slice(1) : href.replace(/^\/+/, "")
      return inWords(innerPath) ?? `/#${innerPath}`
    },
  },
)

export function IchorRouter({ children, ...props }: Omit<RouterProps, "hook"> & { hook?: BaseLocationHook }) {
  return createElement(Router, { hook: useIchorLocation, ...props, children })
}

if (browser) {
  addEventListener("hashchange", () => { tidy(false); told = location.href }, true)
  addEventListener("popstate", () => {
    const next = position()
    const sameDocument = (() => {
      try {
        const prev = new URL(told)
        return prev.pathname === location.pathname && prev.search === location.search
      } catch {
        return false
      }
    })()
    if (location.href !== told) {
      const previous = at
      recordTraversal(previous, where(), next === undefined ? 0 : next - cursor)
    }
    if (next !== undefined) cursor = next
    if (location.href === told || (sameDocument && location.href.includes("#"))) return
    tell()
  }, true)
  let projects: unknown, quests: unknown
  onLive(() => {
    const live = liveSnapshot()
    if (!live.seen || (projects === live.project && quests === live.quest)) return
    projects = live.project; quests = live.quest
    tidy(true)
  })

  const own = new WeakMap<Element, { inner: string; url: string }>()
  const linkOf = (e: Event) => (e.target instanceof Element ? e.target.closest("a[href]") : null)
  const lift = (e: Event) => {
    const a = linkOf(e), href = a?.getAttribute("href")
    if (!a || !href?.startsWith("#")) return
    const url = href === "#" ? "/" : inWords(href.slice(1))
    if (url) { own.set(a, { inner: href, url }); a.setAttribute("href", url) }
  }
  for (const e of ["pointerover", "pointerdown", "focusin", "contextmenu"]) addEventListener(e, lift, true)
  const plain = (e: MouseEvent) => !e.button && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey
  window.addEventListener("click", e => {
    const a = linkOf(e), was = a && own.get(a)
    if (was && plain(e) && a.getAttribute("href") === was.url) a.setAttribute("href", was.inner)
  }, true)
  window.addEventListener("click", e => {
    const a = linkOf(e), href = a?.getAttribute("href")
    if (!a || !href || e.defaultPrevented || !plain(e) || a.hasAttribute("download") || !["", "_self", null].includes(a.getAttribute("target"))) return
    if (!href.startsWith("#") && !(href.startsWith("/") && isPage(href.split(/[?#]/)[0]!))) return
    e.preventDefault()
    if (goAddress(href)) emitJump()
  })
}

export function signInHref(): string {
  if (!browser) return "/auth/login"
  const here = location.pathname + location.search + location.hash
  return here === "/" ? "/auth/login" : `/auth/login?to=${encodeURIComponent(here)}`
}
