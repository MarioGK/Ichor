import { leaderHeard, onLive, projectHeard, questHeard } from "../live.ts"
import { parseRoute } from "../routes.ts"
import { where } from "../where.ts"
import { captionMs, captionParts } from "./captions.ts"
import { captionTicket, showTicket } from "./reaction-caption.ts"
import { captionQueue } from "./caption-clock.ts"
import { godPresenter, type GodCaptionFacts } from "./god-caption.ts"
import type { News } from "./happened.ts"
import { inboxNoticeTop } from "./inbox-position.ts"
import { prefs, subscribePrefs } from "./prefs.ts"
import { MOMENT_INFO, type MomentDetail } from "./types.ts"

type Identity = { project?: string; questId?: string; leaderId?: string; missed?: boolean }
type Caption = Identity & {
  node: HTMLElement
  ticket?: ReturnType<typeof captionTicket>
  god?: GodCaptionFacts
}
let strip: HTMLElement | undefined
let place: (() => void) | undefined
const announced = new WeakSet<HTMLElement>()
function inGodChat(project: string | undefined) {
  if (!project || !godPresenter.accepts(project)) return false
  const route = parseRoute(where())
  return route.at === "w" && route.id === project && route.view === "chat"
}

const queue = captionQueue<Caption>((rows, header) => {
  if (!strip) return
  showTicket(header ? header.paused ? undefined : header.value.ticket : rows[0]?.ticket)
  if (header?.value.god) {
    const { value, ...phase } = header
    godPresenter.show({ ...header.value.god, ...phase })
    // Announce once through the existing log, including identical consecutive events.
    if (phase.paused && !phase.expanded) {
      if (strip.childElementCount) strip.replaceChildren()
    } else if (!announced.has(value.node)) {
      const message = document.createElement("span")
      message.className = "effect-live-status"
      message.textContent = header.value.god.text
      strip.replaceChildren(message)
      announced.add(value.node)
    } else if (strip.firstElementChild?.matches("[data-effect-caption]")) strip.replaceChildren()
    return
  }
  godPresenter.show(null)
  // Keep surviving nodes mounted so the live region announces only additions.
  for (const child of [...strip.children]) if (!rows.some(row => row.node === child)) child.remove()
  for (const row of rows) {
    if (row.node.parentNode === strip) continue
    if (announced.has(row.node)) row.node.setAttribute("aria-hidden", "true")
    strip.append(row.node)
    announced.add(row.node)
  }
  place?.()
}, undefined, row => inGodChat(row.god?.project), allowed)

// A later caption-only transition must not overtake a scene waiting for its card.
export function queueGodCaption(detail: MomentDetail): MomentDetail {
  if (detail.captionQueued || detail.sample || (!detail.questId && detail.name !== "level")) return detail
  const project = detail.project ?? (detail.questId ? questHeard(detail.questId)?.project :
    detail.leaderId ? leaderHeard(detail.leaderId)?.project : undefined)
  if (!inGodChat(project) || !captionMoment(detail)) return detail
  return { ...detail, captionQueued: true }
}

function allowed({ project, questId, leaderId }: Identity) {
  const route = parseRoute(where())
  if (project && (!projectHeard(project) || (route.at === "w" && project !== route.id))) return false
  if (questId !== undefined && (!questId || !project || questHeard(questId)?.project !== project)) return false
  if (leaderId !== undefined && (!leaderId || !project || leaderHeard(leaderId)?.project !== project)) return false
  return true
}

// A delayed scene must not fall back to speaking an identity the chat can no longer show.
export function chatSceneAllowed(detail: MomentDetail) {
  if (detail.sample) return true
  const route = parseRoute(where())
  if (route.at !== "w" || route.view !== "chat") return true
  if (detail.name === "level" ? !detail.leaderId : !detail.questId) return false
  const project = detail.project ?? route.id
  const leaderId = detail.leaderId ?? (detail.questId ? questHeard(detail.questId)?.hero : undefined)
  return allowed({ project, questId: detail.questId, leaderId })
}

// A delivery may also arrive as a return highlight, including after a reconnect.
// Ordinary moments have no stable sequence number: never collapse
// two live occurrences just because they have identical wording.
const deliveries = new Map<string, number>()
const highlights = new Map<string, number>()

export function captionMoment(detail: MomentDetail, illustrate?: (node: HTMLElement, d: MomentDetail) => void) {
  if (!chatSceneAllowed(detail)) return false
  if (detail.captionQueued) return true
  if (prefs().strength === "none") return false
  if (detail.name === "wound" && detail.repairCount) return true
  const delivery = !detail.captionOnly && (detail.name === "delivered" || detail.name === "live")
  const ids = new Set(delivery && detail.questIds?.length ? detail.questIds : [detail.questId])
  let covered = false
  for (const questId of ids) {
    const q = questId ? questHeard(questId) : undefined
    if (questId && !q) continue
    const primary = questId === detail.questId
    const leaderId = (primary ? detail.leaderId : undefined) ?? q?.hero
    const leader = leaderId ? leaderHeard(leaderId) : undefined
    const project = (primary ? detail.project : undefined) ?? q?.project ?? leader?.project
    const chat = inGodChat(project)
    if (!allowed({ project, questId, leaderId: chat ? leaderId : leader?.id })) continue
    const ended = (primary ? detail.ended : undefined) ?? q?.ended
    if (delivery && questId && ended !== undefined) {
      if ((deliveries.get(questId) ?? -Infinity) >= ended) { covered = true; continue }
      deliveries.set(questId, ended)
    }
    if (!delivery && q && ((!detail.captionOnly && document.hidden) || chat)) {
      const last = q.events?.findLast(e => e.what !== "step")
      if (last && (last.what === detail.name || (last.what === "done" && (detail.name === "task" || detail.name === "vein"))
        || (detail.name === "asks" && (q.state === "asking" || q.state === "push?")))) {
        highlights.set(q.id, Math.max(last.at, highlights.get(q.id) ?? -Infinity))
      }
    }
    const questN = (primary ? detail.questN : undefined) ?? q?.n
    const questTitle = (primary ? detail.questTitle : undefined) ?? q?.title
    const leaderName = (primary && (leader || !chat) ? detail.leaderName : undefined) ?? leader?.name
    const report = delivery && questId ? (primary ? detail.report : undefined) ?? !!q?.report : detail.report
    const parts = captionParts({
      ...detail, project, questId, leaderId, questN, questTitle,
      leaderName,
      count: delivery && questId ? 1 : detail.count,
      report,
      stateLabel: delivery && ids.size > 1 ? undefined : (primary ? detail.stateLabel : undefined),
      stateExplanation: primary ? detail.stateExplanation : undefined,
      questIds: undefined,
    })
    const node = document.createElement("p")
    const ticket = primary && detail.reaction ? captionTicket(detail) : undefined
    if (ticket) node.dataset.occurrence = String(ticket.id)
    node.dataset.effectCaption = ""
    node.dataset.moment = detail.name
    if (questId) node.dataset.quest = questId
    if (parts.heading) {
      const heading = document.createElement("strong")
      heading.dataset.effectState = ""
      heading.textContent = parts.heading
      node.append(heading)
      if (parts.body) {
        const body = document.createElement("span")
        body.dataset.effectText = ""
        body.textContent = parts.body
        node.append(" ", body)
      }
    } else {
      node.textContent = parts.body
    }
    illustrate?.(node, detail)
    const god = !detail.sample && project && (questId || (detail.name === "level" && leader)) ? {
      project, questId, questN, title: questTitle ?? "", leaderId: leader?.id,
      leaderName, level: detail.level, decision: detail.decision, report,
      confirmedLive: primary ? detail.impact?.confirmedLive : undefined, occurrence: ticket?.id,
      moment: detail.name, state: parts.heading ?? MOMENT_INFO[detail.name].label, text: parts.text,
    } : undefined
    // Retire superseded return captions still waiting behind another notice;
    // keep mounted/paused active rows and foreground duplicates intact.
    const missed = chat ? detail.missed ?? detail.silent : detail.silent
    if (missed && questId) {
      queue.retain(row => !(row.missed && row.questId === questId && !announced.has(row.node)))
    }
    queue.push({ node, ticket, project, questId, leaderId: leader?.id, god, missed }, captionMs(illustrate ? Array.from(node.children, el => el.textContent).join(" ") : parts.text))
    covered = true
  }
  return covered
}

export function captionNews(n: News) {
  const q = questHeard(n.quest)
  if (!q || q.project !== n.project || (highlights.get(q.id) ?? -Infinity) >= n.at) return
  const event = q.events?.findLast(e => e.at <= n.at && ["done", "taken", "passed", "back"].includes(e.what))
  const what = event?.what
  const name = n.kind === "live" ? "delivered" : n.kind === "you" ? q.state === "stuck" ? "stuck" : "asks"
    : what === "taken" || what === "passed" || what === "back" ? what : "vein"
  const decision = name === "asks" ? (q.state === "push?" ? "release" : q.state === "asking" ? "plan" : undefined) : undefined
  const why = name === "stuck" || name === "asks" ? q.why : undefined
  if (captionMoment({
    name,
    questId: q.id,
    project: q.project,
    ended: n.at,
    taskN: n.kind === "part" ? event?.n : undefined,
    ...(decision ? { decision } : {}),
    ...(why ? { why } : {}),
  }))
    highlights.set(q.id, n.at)
}

/** A press that outlives its caption must not dismiss the next update. */
export function dismissBoardCaption(node: Element | null) {
  if (node && node.parentElement === strip && node.matches("[data-effect-caption]") &&
    strip?.closest('.app[data-view="board"]')) queue.retain(row => row.node !== node)
}

export function mountCaptions(host: HTMLElement) {
  strip = host
  const disconnect = godPresenter.connect(queue)
  const viewport = window.visualViewport
  const filter = () => queue.retain(allowed)
  const modal = 'dialog[open], [aria-modal="true"]'
  // The answer can start with a choice or disclosure before a field is visible.
  const obstacles = ".mn-phonebar, .tabbar, .gb-actions, .write, .toast, textarea, input:not([type=hidden]), " +
    ".help-answer, :is(.gq-page, .ib-page) :is(button, summary, select, a)"
  // Temporary update labels can move an existing answer field when they appear or expire.
  const layoutChanges = obstacles + ", .effect-offer, .gb-row-state-note, .gchat-item, .gb-row, .gb-win-item"
  const docked = () => host.matches('.gq-page[data-quest] ~ .effect-captions, .app[data-view="board"] > .effect-captions')
  const position = () => {
    if (!host.childElementCount || host.firstElementChild?.matches(".effect-live-status")) return
    if (docked()) {
      host.style.width = ""
      return
    }
    const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0
    const width = viewport?.width ?? innerWidth
    let bottom = top + (viewport?.height ?? innerHeight)
    const offer = document.querySelector(".effect-offer")?.getBoundingClientRect()
    if (offer?.height) bottom = Math.min(bottom, offer.top)
    host.style.width = width + "px"
    host.style.left = left + "px"
    const notice = host.firstElementChild!
    const box = notice.getBoundingClientRect()
    if (notice.matches(".inbox-moment")) {
      // Search with the actual illustration bounds. The padded host can be
      // taller than a safe gap, especially for a return with findings.
      const inset = box.top - host.getBoundingClientRect().top
      const fit = (rect: DOMRect) => inboxNoticeTop(rect, top + inset, bottom - inset - rect.height)
      let y = fit(box)
      if (y === undefined && !notice.hasAttribute("data-tight")) {
        notice.setAttribute("data-tight", "")
        y = fit(notice.getBoundingClientRect())
      }
      if (y !== undefined) {
        host.style.top = y - inset + "px"
        return
      }
    }
    // Move above stacked controls from the bottom up, independent of DOM order.
    const controls = [...document.querySelectorAll(obstacles + ", :focus")]
    // A new quest often sits directly above the composer. Leave its animation
    // visible, using the empty space above a short conversation when available.
    const quest = host.firstElementChild!.getAttribute("data-quest")
    if (quest) {
      const rows = document.querySelectorAll(`:is(.gchat-qrow, .gchat-qcard, .gb-row)[data-quest="${CSS.escape(quest)}"]`)
      for (const row of rows) {
        const chat = row.closest(".chat")
        const first = chat?.querySelector(".gchat-stream > :first-child")
        if (chat && first && first.getBoundingClientRect().top >= chat.getBoundingClientRect().top + host.offsetHeight) {
          controls.push(...chat.querySelectorAll(".gchat-stream > *"))
        } else controls.push(row)
      }
    }
    const landing = quest && host.firstElementChild!.matches('[data-moment="live"], [data-moment="delivered"]')
      && document.querySelector(`.gb-win-item[data-quest="${CSS.escape(quest)}"]`)
    if (landing) controls.push(landing)
    const rects = controls.filter(el => !host.contains(el)).map(el => {
      const r = el.getBoundingClientRect()
      return el === landing ? new DOMRect(r.left, r.top, r.width, r.height + 48) : r
    })
      .filter(r => r.height && r.width && r.left < box.right && r.right > box.left && r.top >= top + host.offsetHeight)
      .sort((a, b) => b.top - a.top)
    for (const r of rects) if (r.top < bottom && r.bottom > bottom - host.offsetHeight) bottom = r.top
    host.style.top = Math.max(top, bottom - host.offsetHeight) + "px"
  }
  place = position
  const refresh = () => {
    const paused = document.hidden || !document.hasFocus() || document.querySelector(modal)
    queue.capacity(paused ? 0 : 1)
    queue.refresh()
  }
  const preference = () => { if (prefs().strength === "none") queue.clear() }
  const off = subscribePrefs(preference)
  const stop = onLive(filter)
  const size = new ResizeObserver(position)
  size.observe(host)
  document.addEventListener("focusin", position)
  const onScroll = (event: Event) => {
    if (host.childElementCount && event.target instanceof Element && event.target.matches(".gb-panel, .gchat .chat, .ib-page, .gq-scroll")) position()
  }
  document.addEventListener("scroll", onScroll, true)
  const dialogs = new MutationObserver(records => {
    for (const r of records) {
      if (r.type === "attributes" || [...r.addedNodes, ...r.removedNodes].some(n =>
        n instanceof Element && (n.matches(modal) || n.querySelector(modal)))) return refresh()
    }
    if (host.childElementCount && records.some(r => [...r.addedNodes, ...r.removedNodes].some(n =>
      n instanceof Element && (n.matches(layoutChanges) || n.querySelector(layoutChanges))))) position()
  })
  dialogs.observe(document.body, { childList: true, subtree: true, attributeFilter: ["open", "aria-modal"] })
  const hide = () => queue.capacity(0)
  window.addEventListener("pagehide", hide)
  document.addEventListener("visibilitychange", refresh)
  for (const event of ["hashchange", "focus", "blur", "pageshow"]) window.addEventListener(event, refresh)
  viewport?.addEventListener("resize", position)
  viewport?.addEventListener("scroll", position)
  refresh()
  return () => {
    off()
    stop()
    size.disconnect()
    document.removeEventListener("focusin", position)
    document.removeEventListener("scroll", onScroll, true)
    place = undefined
    dialogs.disconnect()
    window.removeEventListener("pagehide", hide)
    document.removeEventListener("visibilitychange", refresh)
    for (const event of ["hashchange", "focus", "blur", "pageshow"]) window.removeEventListener(event, refresh)
    viewport?.removeEventListener("resize", position)
    viewport?.removeEventListener("scroll", position)
    queue.capacity(0)
    queue.clear()
    disconnect()
    strip = undefined
    deliveries.clear()
    highlights.clear()
  }
}
