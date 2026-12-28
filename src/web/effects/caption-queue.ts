import { leaderHeard, onLive, projectHeard, questHeard } from "../live.ts"
import { parseRoute } from "../routes.ts"
import { where } from "../where.ts"
import { captionMs, captionParts } from "./captions.ts"
import { captionQueue } from "./caption-clock.ts"
import type { News } from "./happened.ts"
import { inboxNoticeTop } from "./inbox-position.ts"
import { prefs, subscribePrefs } from "./prefs.ts"
import type { MomentDetail } from "./types.ts"

type Caption = { node: HTMLElement; project?: string; questId?: string; leaderId?: string; silent?: boolean }
let strip: HTMLElement | undefined
let place: (() => void) | undefined
const announced = new WeakSet<HTMLElement>()
const queue = captionQueue<Caption>(rows => {
  if (!strip) return
  // Keep surviving nodes mounted so the live region announces only additions.
  for (const child of [...strip.children]) if (!rows.some(row => row.node === child)) child.remove()
  for (const row of rows) {
    if (row.node.parentNode === strip) continue
    if (announced.has(row.node)) row.node.setAttribute("aria-hidden", "true")
    strip.append(row.node)
    announced.add(row.node)
  }
  place?.()
})

function allowed({ project, questId, leaderId }: Omit<Caption, "node">) {
  const route = parseRoute(where())
  if (project && (!projectHeard(project) || (route.at === "w" && project !== route.id))) return false
  if (questId && questHeard(questId)?.project !== project) return false
  if (leaderId && leaderHeard(leaderId)?.project !== project) return false
  return true
}

// A delivery may also arrive as a return highlight, including after a reconnect.
// Ordinary moments have no stable sequence number: never collapse
// two live occurrences just because they have identical wording.
const deliveries = new Map<string, number>()
const highlights = new Map<string, number>()

export function captionMoment(detail: MomentDetail, illustrate?: (node: HTMLElement, d: MomentDetail) => void) {
  if (prefs().strength === "none") return false
  if (detail.name === "wound" && detail.repairCount) return true
  const delivery = !detail.captionOnly && (detail.name === "delivered" || detail.name === "live")
  const ids = new Set(delivery && detail.questIds?.length ? detail.questIds : [detail.questId])
  let covered = false
  for (const questId of ids) {
    const q = questId ? questHeard(questId) : undefined
    if (questId && !q) continue
    const primary = questId === detail.questId
    const leaderId = (primary && detail.leaderId) || q?.hero
    const leader = leaderId ? leaderHeard(leaderId) : undefined
    const project = (primary ? detail.project : undefined) ?? q?.project ?? leader?.project
    if (!allowed({ project, questId, leaderId: leader?.id })) continue
    const ended = (primary ? detail.ended : undefined) ?? q?.ended
    if (delivery && questId && ended !== undefined) {
      if (deliveries.get(questId) === ended) { covered = true; continue }
      deliveries.set(questId, ended)
    }
    if (!detail.captionOnly && !delivery && q && document.hidden) {
      const last = q.events?.findLast(e => e.what !== "step")
      if (last && (last.what === detail.name || (last.what === "done" && (detail.name === "task" || detail.name === "vein"))
        || (detail.name === "asks" && (q.state === "asking" || q.state === "push?")))) highlights.set(q.id, last.at)
    }
    const parts = captionParts({
      ...detail, project, questId, leaderId,
      questN: (primary ? detail.questN : undefined) ?? q?.n,
      questTitle: (primary ? detail.questTitle : undefined) ?? q?.title,
      leaderName: (primary ? detail.leaderName : undefined) ?? leader?.name,
      count: delivery && questId ? 1 : detail.count,
      report: delivery && questId ? (primary ? (detail.report ?? !!q?.report) : (q ? !!q.report : detail.report)) : detail.report,
      stateLabel: delivery && ids.size > 1 ? undefined : (primary ? detail.stateLabel : undefined),
      stateExplanation: primary ? detail.stateExplanation : undefined,
      questIds: undefined,
    })
    const node = document.createElement("p")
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
    // Retire superseded return captions still waiting behind another notice;
    // keep mounted/paused active rows and foreground duplicates intact.
    if (detail.silent && questId) {
      queue.retain(row => !(row.silent && row.questId === questId && !announced.has(row.node)))
    }
    queue.push({ node, project, questId, leaderId: leader?.id, silent: detail.silent }, captionMs(illustrate ? Array.from(node.children, el => el.textContent).join(" ") : parts.text))
    covered = true
  }
  return covered
}

export function captionNews(n: News) {
  const q = questHeard(n.quest)
  if (!q || q.project !== n.project || highlights.get(q.id) === n.at) return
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

export function mountCaptions(host: HTMLElement) {
  strip = host
  const viewport = window.visualViewport
  const filter = () => queue.retain(allowed)
  const modal = 'dialog[open], [aria-modal="true"]'
  const obstacles = ".mn-phonebar, .tabbar, .gb-actions, .write, .toast, textarea, input:not([type=hidden])"
  // Temporary update labels can move an existing answer field when they appear or expire.
  const layoutChanges = obstacles + ", .gb-row-state-note, .gchat-item, .gb-row, .gb-win-item"
  const position = () => {
    if (!host.childElementCount) return
    const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0
    const width = viewport?.width ?? innerWidth
    let bottom = top + (viewport?.height ?? innerHeight)
    host.style.width = width + "px"
    host.style.left = left + "px"
    const box = host.firstElementChild!.getBoundingClientRect()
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
    let y = Math.max(top, bottom - host.offsetHeight)
    if (host.firstElementChild!.matches(".inbox-moment")) {
      const inset = box.top - host.getBoundingClientRect().top
      y = inboxNoticeTop(box, top + inset, y + inset) - inset
    }
    host.style.top = y + "px"
  }
  place = position
  const refresh = () => {
    filter()
    const paused = document.hidden || !document.hasFocus() || document.querySelector(modal)
    queue.capacity(paused ? 0 : 1)
    position()
  }
  const preference = () => { if (prefs().strength === "none") queue.clear() }
  const off = subscribePrefs(preference)
  const stop = onLive(filter)
  const size = new ResizeObserver(position)
  size.observe(host)
  document.addEventListener("focusin", position)
  const onScroll = (event: Event) => {
    if (host.childElementCount && event.target instanceof Element && event.target.matches(".gb-panel, .gchat .chat")) position()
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
  document.addEventListener("visibilitychange", refresh)
  for (const event of ["hashchange", "focus", "blur", "pageshow"]) window.addEventListener(event, refresh)
  viewport?.addEventListener("resize", refresh)
  viewport?.addEventListener("scroll", refresh)
  refresh()
  return () => {
    off()
    stop()
    size.disconnect()
    document.removeEventListener("focusin", position)
    document.removeEventListener("scroll", onScroll, true)
    place = undefined
    dialogs.disconnect()
    document.removeEventListener("visibilitychange", refresh)
    for (const event of ["hashchange", "focus", "blur", "pageshow"]) window.removeEventListener(event, refresh)
    viewport?.removeEventListener("resize", refresh)
    viewport?.removeEventListener("scroll", refresh)
    queue.capacity(0)
    queue.clear()
    strip = undefined
    deliveries.clear()
    highlights.clear()
  }
}
