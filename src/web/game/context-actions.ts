import { hasInbox } from "../decisions.ts"
import { isPage, words } from "../../address.ts"
import { canRejectQuest } from "../../reject-quest.ts"
import { isOwner } from "../../rights.ts"
import type { IconName } from "../icons.tsx"
import { liveSnapshot } from "../live.ts"
import { agentsHref, changesHref, proofHref, questHref } from "../places.ts"
import { copyToClipboard } from "../reply.tsx"
import { canSee, citadelPath, cityPath, parseRoute } from "../routes.ts"
import { go, innerOf, where } from "../where.ts"
import { messageActions } from "./chat/message-actions.ts"
import { pushToast } from "./kit.tsx"
import { requestRejection } from "./reject-quest.tsx"
import { openSearch } from "./search.tsx"

type Action = { icon: IconName; label: string; run: () => void }
export type Context = { title: string; actions: Action[] }

const enc = encodeURIComponent

/** Build from the same visible documents and routes as the page. No orders,
 * confirmation bypasses, or optimistic updates live in the context menu. */
export function actionsFor(target: Element, project?: string): Context | undefined {
  const live = liveSnapshot()
  const guest = live.me?.role === "guest", member = live.me?.role === "member"
  const actions: Action[] = []
  const add = (icon: IconName, label: string, run: () => void) => actions.push({ icon, label, run })
  const allowed = (path: string) => {
    const route = parseRoute(path)
    return route.matched && canSee(route.name, guest, member, hasInbox(live.me, live.project))
      && (route.at !== "w" || live.project.some(p => p.id === route.id))
  }
  const visit = (icon: IconName, label: string, path: string) => {
    if (!allowed(path) || path.replace(/^#/, "") === where()) return
    add(icon, label, () => {
      target.closest(".atlas-full")?.querySelector<HTMLElement>(".atlas-size")?.click()
      go(path)
    })
  }
  const copy = (icon: IconName, label: string, value: string) => add(icon, label, async () => {
    if (await copyToClipboard(value)) pushToast("Copied")
    else pushToast("Couldn’t copy to clipboard", { tone: "bad" })
  })
  const share = (path: string, label: string, external = false) => {
    const to = path.replace(/^#/, "")
    if (!external && !allowed(to)) return
    const url = external ? path : new URL(words(to, live.project, live.quest) ?? "/#" + to, location.origin).href
    add("open-tab", "Open in new tab", () => window.open(url, "_blank", "noopener,noreferrer"))
    copy("copy-link", label, url)
  }
  const finish = (title: string) => actions.length ? { title, actions } : undefined
  const code = target.closest("pre,code")?.textContent
  if (code) copy("copy-code", "Copy code", code)
  const nav = target.closest<HTMLElement>("[data-nav]")
  const link = target.closest<HTMLAnchorElement>("a[href]")
  if (link && (!/^https?:$/.test(link.protocol) || link.hasAttribute("download"))) return
  const internal = link && link.origin === location.origin && isPage(link.pathname)
  const path = nav?.dataset.nav ?? (internal ? innerOf(link.pathname + link.search + link.hash) : undefined)
  const parsed = path ? parseRoute(path) : undefined
  const questLink = parsed?.name === "workspace-quest" || parsed?.name === "workspace-agent"
  const linked = questLink && live.quest.find(q => q.id === parsed.quest && q.project === parsed.id)
  if (questLink && !linked) return
  const route = path && allowed(path) ? parsed : undefined
  const row = target.closest<HTMLElement>("[data-party],[data-quest],[data-place]")
  const id = row?.dataset.party ?? row?.dataset.quest ?? row?.dataset.place
  const q = !guest && (route?.name === "workspace-quest" && !route.target
    ? linked
    : !link && !nav && id && live.quest.find(q => q.id === id))
  if (q) {
    const scope = { at: "w", id: q.project } as const
    const quest = questHref(scope, q.id)
    visit("open-quest", "Open quest", quest)
    if (isOwner(live.me) && !q.may) {
      visit("heroes", "View agents", agentsHref(scope, q.id))
      visit("diff", "View changes", changesHref(scope, q.id))
    }
    visit("tests", "View proof", proofHref(scope, q.id))
    share(quest, "Copy quest link")
    copy("copy-number", "Copy quest number", "#" + q.n)
    copy("copy-name", "Copy title", q.title)
    if (live.me?.role === "owner" && canRejectQuest(q) && live.project.some(p => p.id === q.project && !p.archived)) {
      add("decline", "Reject quest", () => {
        target.closest(".atlas-full")?.querySelector<HTMLElement>(".atlas-size")?.click()
        requestRejection(q)
      })
    }
    return finish("#" + q.n + " · " + q.title)
  }
  if (link || nav) {
    const name = (nav?.querySelector("span:not([aria-hidden])") ?? link)?.textContent?.trim()
    if (path && route) {
      visit("out", "Open here", path)
      share(path, "Copy link")
    } else if (link && !internal) share(link.href, "Copy link", true)
    if (link && name) copy("copy-text", "Copy link text", name)
    return finish(name || link?.hostname || "Navigation")
  }
  const message = target.closest<HTMLElement>(".gchat-item[data-msg]")
  const handlers = message && messageActions.get(message)
  if (handlers) {
    if (handlers.reply) add("reply", "Reply", handlers.reply)
    add("copy-text", "Copy message", handlers.copy)
    if (project) share("w/" + enc(project) + "/chat/" + enc(message.dataset.msg!), "Copy message link")
    return finish("Message")
  }
  const god = target.closest<HTMLElement>("[data-god]")?.dataset.god
  const hero = target.closest<HTMLElement>("[data-leader]")?.dataset.leader
  const leader = hero && live.leader.find(l => l.id === hero)
  const p = !guest && live.project.find(p => p.id === (god ?? (leader ? leader.project : project)))
  const map = target.closest(".atlas-map")
  if (p && (god || map || leader || id?.startsWith("city:") || id === "citadel")) {
    const base = "w/" + enc(p.id)
    if (leader) {
      const profile = base + "/leaders/" + enc(leader.id)
      visit("heroes", "Open hero", profile)
      if (leader.quest) visit("open-quest", "Current quest", questHref({ at: "w", id: p.id }, leader.quest))
      visit("open-map", "Open map", base)
      share(profile, "Copy hero link")
      copy("copy-name", "Copy name", leader.name)
      return finish(leader.name)
    }
    const city = id?.startsWith("city:") ? cityPath(p.id, id.slice(5)) : undefined
    const keep = citadelPath(p.id)
    if (city) {
      visit("open-map", "Enter city", city)
      const first = (row?.dataset.holds || row?.dataset.members)?.split(" ")[0]
      const quest = first && live.quest.find(q => q.project === p.id && q.id === first)
      if (quest) visit("open-quest", "Open quest #" + quest.n, questHref({ at: "w", id: p.id }, quest.id))
    } else if (map || id === "citadel") {
      visit("citadel", "Open citadel", keep)
      const size = map?.querySelector<HTMLElement>(".atlas-size")
      const reset = map?.querySelector<HTMLElement>(".atlas-ctrl-whole:enabled")
      if (size) add(map?.closest(".atlas-full") ? "collapse" : "expand", size.getAttribute("aria-label")!, () => size.click())
      if (reset) add("find-map", "Fit whole map", () => reset.click())
    } else visit("open-map", "Open map", base)
    visit("open-chat", "Chat with God", base + "/chat")
    visit("open-board", "Quest board", base + "/board")
    visit("heroes", "Heroes", base + "/leaders")
    if (god) visit("open-settings", "Workspace settings", base + "/setup")
    share(city ?? (id === "citadel" ? keep : base), city ? "Copy city link" : id === "citadel" ? "Copy citadel link" : "Copy map link")
    return finish(city ? row?.getAttribute("aria-label")?.split(".")[0] || "City" : id === "citadel" ? "Citadel" : p.name)
  }
  const entry = target.closest<HTMLElement>("[data-entry]")?.dataset.entry
  if (entry && hasInbox(live.me, live.project)) {
    const inbox = "inbox/" + enc(entry)
    visit("open-inbox", "Open question", inbox)
    share(inbox, "Copy inbox link")
    visit("bell", "Notification settings", "settings/notifications")
    return finish("Inbox")
  }
  const server = target.closest(".sv-machine")?.querySelector(".sv-mname")?.textContent?.trim()
  if (server) copy("copy-name", "Copy server name", server)
  if (!guest) add("search-here", "Search Ichor", openSearch)
  visit("citadel", "All Gods", "menu")
  visit("open-inbox", "Inbox", "inbox")
  visit("open-settings", "Settings", "settings")
  share(where(), "Copy page link")
  return finish(server || "Ichor")
}
