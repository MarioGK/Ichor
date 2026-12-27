import { leaderHeard, onLive, projectHeard, questHeard } from "../live.ts"
import { parseRoute } from "../routes.ts"
import { where } from "../where.ts"
import { captionMs, captionParts } from "./captions.ts"
import { captionQueue } from "./caption-clock.ts"
import type { News } from "./happened.ts"
import { prefs, subscribePrefs } from "./prefs.ts"
import type { MomentDetail } from "./types.ts"

type Caption = { node: HTMLElement; project?: string; questId?: string; leaderId?: string }
let strip: HTMLElement | undefined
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
  reserve()
})

function allowed({ project, questId, leaderId }: Omit<Caption, "node">) {
  const route = parseRoute(where())
  if (project && (!projectHeard(project) || (route.at === "w" && project !== route.id))) return false
  if (questId && questHeard(questId)?.project !== project) return false
  if (leaderId && leaderHeard(leaderId)?.project !== project) return false
  return true
}

// A delivery may also arrive as a return highlight, or retry after a missing
// map target. Ordinary moments have no stable sequence number: never collapse
// two live occurrences just because they have identical wording.
const deliveries = new Map<string, number>()
const highlights = new Map<string, number>()

export function captionMoment(detail: MomentDetail) {
  if (prefs().strength === "none") return false
  const delivery = !detail.captionOnly && (detail.name === "delivered" || detail.name === "live")
  const ids = delivery && detail.questIds?.length ? new Set(detail.questIds) : [detail.questId]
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
    queue.push({ node, project, questId, leaderId: leader?.id }, captionMs(parts.text))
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

function reserve() {
  const app = strip?.parentElement
  if (!strip || !app) return
  if (strip.childElementCount) app.style.setProperty("--caption-height", strip.offsetHeight + "px")
  else app.style.removeProperty("--caption-height")
}

export function mountCaptions(host: HTMLElement) {
  strip = host
  const viewport = window.visualViewport
  const filter = () => queue.retain(allowed)
  const modal = 'dialog[open]:not(.atlas-full), [aria-modal="true"]'
  const full = "dialog.atlas-full[open]"
  const watched = modal + ", .atlas-full"
  const home = host.parentElement!
  const refresh = () => {
    filter()
    const parent = document.querySelector(full) ?? home
    if (host.parentElement !== parent) {
      host.parentElement?.style.removeProperty("--caption-height")
      parent.append(host)
      reserve()
    }
    const height = viewport?.height ?? innerHeight
    host.style.top = (viewport?.offsetTop ?? 0) + "px"
    host.style.left = (viewport?.offsetLeft ?? 0) + "px"
    host.style.width = (viewport?.width ?? innerWidth) + "px"
    const paused = document.hidden || !document.hasFocus() || document.querySelector(modal)
    queue.capacity(paused ? 0 : height < 560 ? 1 : 2)
  }
  const preference = () => { if (prefs().strength === "none") queue.clear() }
  const off = subscribePrefs(preference)
  const stop = onLive(filter)
  const size = new ResizeObserver(reserve)
  size.observe(host)
  const dialogs = new MutationObserver(records => {
    for (const r of records) {
      if (r.type === "attributes" || [...r.addedNodes, ...r.removedNodes].some(n =>
        n instanceof Element && (n.matches(watched) || n.querySelector(watched)))) return refresh()
    }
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
    dialogs.disconnect()
    document.removeEventListener("visibilitychange", refresh)
    for (const event of ["hashchange", "focus", "blur", "pageshow"]) window.removeEventListener(event, refresh)
    viewport?.removeEventListener("resize", refresh)
    viewport?.removeEventListener("scroll", refresh)
    queue.capacity(0)
    queue.clear()
    if (host.parentElement !== home) home.append(host)
    strip = undefined
    deliveries.clear()
    highlights.clear()
  }
}
