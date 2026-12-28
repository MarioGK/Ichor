/** Resolve a single rendered destination after React commits the live update. */
import { liveSnapshot, questHeard } from "../live.ts"
import { parseRoute } from "../routes.ts"
import { where } from "../where.ts"
import { visibleBox } from "./places.ts"
import type { MomentDetail } from "./types.ts"

export function contextual(d: MomentDetail) {
  return !d.sample && !!d.questId && (d.name === "task" || d.name === "vein" ||
    d.name === "judge" || d.name === "back" || (d.name === "asks" && d.decision === "release") ||
    d.name === "live" || d.name === "delivered")
}

export function confirmed(d: MomentDetail) {
  const q = d.questId && questHeard(d.questId)
  return !!q && q.state === "delivered" && !q.report && !q.broke && !q.undo && !d.report &&
    d.impact?.confirmedLive === true && d.ended === q.ended &&
    liveSnapshot().project.some(p => p.id === q.project && p.live)
}

type Surface = "board" | "quest" | "chat"
export type Destination = { surface: Surface; root: HTMLElement; pane: HTMLElement; card: HTMLElement; endpoint: Element }

/** null means wait for the destination, undefined means keep the catalogue scene. */
export function destination(d: MomentDetail): Destination | null | undefined {
  if (!contextual(d) || !d.questId) return
  const delivery = d.name === "delivered" || d.name === "live"
  if (delivery && !confirmed(d)) return d.name === "live" || d.report || d.impact?.confirmedLive ? null : undefined
  const q = questHeard(d.questId)
  if (!q || (d.project && q.project !== d.project)) return null
  const route = parseRoute(where())
  const review = d.name === "judge" || d.name === "back"
  const release = d.decision === "release"
  const cards = document.querySelectorAll<HTMLElement>(
    `[data-quest="${CSS.escape(d.questId)}"]:is(.gb-row,.gb-win-item,.gq-page,.gchat-qrow,.gchat-qcard)`)
  let best: Destination | undefined, score = -1, supported = false
  for (const card of cards) {
    if (card.closest('[hidden],[inert],[aria-hidden=true],[data-hidden=true],[data-motion-caption],[data-effect-caption]')) continue
    const surface = card.matches(".gq-page") ? "quest" : card.closest(".gb-root") ? "board" : "chat"
    const detail = surface === "quest", board = surface === "board"
    if (!delivery && review !== detail) continue
    const root = detail ? card : card.closest<HTMLElement>(board ? delivery ? ".gb-deck" : ".gb-root" : ".gchat")
    const pane = detail ? card.querySelector<HTMLElement>(".gq-scroll") : board ? card.closest<HTMLElement>(".gb-panel") : root
    if (!root || !pane || !visibleBox(pane)) continue
    supported = true
    if (!visibleBox(card)) continue
    let selector: string
    if (delivery) {
      if (!card.matches('.gb-win-item,.gq-page-live,.gchat-qrow[data-tier="live"]')) continue
      selector = detail ? ".jf-victory-hero" : board ? ".face,.gb-art-svg" : ".gchat-qrow-end"
    } else if (review) {
      if (card.dataset.state !== (d.name === "judge" ? "judging" : "working") || q.state !== card.dataset.state) continue
      selector = ".gq-journey"
    } else if (release) {
      if (q.state !== "push?" || (board && card.dataset.state !== "push?")) continue
      if (board && !visibleBox(root.querySelector('.gb-ftab[data-group="you"] .gb-ftab-n'))) continue
      selector = board ? '[data-main-button],[data-move="push"]' : '[data-move="push"]'
    } else {
      if (d.impact?.fromPct === undefined || d.impact.toPct === undefined || d.impact.toPct <= d.impact.fromPct) continue
      selector = board ? ".gb-row-bar" : ".gchat-thin-bar"
    }
    const endpoint = [...card.querySelectorAll(selector)].find(e => visibleBox(e))
    if (!endpoint) continue
    const area = visibleBox(endpoint)!.area
    const priority = area + (route.view === surface ? 1e9 : 0)
    if (priority > score) {
      score = priority
      best = { surface, root, pane, card, endpoint }
    }
  }
  if (best) return best
  if (supported || delivery || (review ? route.view === "quest" : ["chat", "board"].includes(route.view))) return null
}
