/** Resolve a single rendered destination after React commits the live update. */
import { liveSnapshot, questHeard, useLiveStore } from "../live.ts"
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
  return !!q && (!d.project || q.project === d.project) && q.state === "delivered" && !q.report && !q.broke && !q.undo && !d.report &&
    d.impact?.confirmedLive === true && Number.isFinite(d.ended) && d.ended === q.ended &&
    liveSnapshot().project.some(p => p.id === q.project && p.live)
}

type Surface = "board" | "quest" | "chat"
export type Destination = { surface: Surface; root: HTMLElement; pane: HTMLElement; card: HTMLElement; endpoint: Element }
type Located = Destination & { clip: DOMRect }

/** null means wait for the destination, undefined means keep the catalogue scene. */
export function destination(d: MomentDetail): Located | null | undefined {
  if (!contextual(d) || !d.questId) return
  const delivery = d.name === "delivered" || d.name === "live"
  const q = questHeard(d.questId)
  if (!q || (d.project && q.project !== d.project)) return null
  const route = parseRoute(where())
  if (route.at === "w" && route.id !== q.project) return null
  if (delivery && !confirmed(d)) return d.name === "live" || d.report || d.impact?.confirmedLive ? null : undefined
  const review = d.name === "judge" || d.name === "back"
  const release = d.name === "asks" && d.decision === "release"
  if (review && q.state !== (d.name === "judge" ? "judging" : "working")) return null
  if (release && (q.state !== "push?" || q.wants)) return null
  if (d.name === "task" || d.name === "vein") {
    const { fromPct, toPct } = d.impact ?? {}
    if (q.state !== "working" || fromPct === undefined || toPct === undefined ||
      !(0 <= fromPct && fromPct < toPct && toPct <= 100)) return null
    if (d.taskN !== undefined && !useLiveStore.getState().tasksByQuest.get(d.questId)
      ?.some(t => t.n === d.taskN && t.state === "done")) return null
  }

  const cards = document.querySelectorAll<HTMLElement>(
    `[data-quest="${CSS.escape(d.questId)}"]:is(.gb-row,.gb-win-item,.gq-page,.gchat-qrow,.gchat-qcard)`)
  let best: Located | undefined, score = -1
  for (const card of cards) {
    if (card.dataset.state !== q.state ||
      card.closest('[hidden],[inert],[aria-hidden=true],[data-hidden=true],[data-motion-caption],[data-effect-caption]')) continue
    const surface = card.matches(".gq-page") ? "quest" : card.matches(".gb-row,.gb-win-item") ? "board" : "chat"
    const detail = surface === "quest", board = surface === "board"
    if (detail && route.view === "quest" && route.quest !== d.questId) continue
    const root = detail ? card : card.closest<HTMLElement>(board ? delivery ? ".gb-deck" : ".gb-root" : ".gchat")
    const pane = detail ? card.querySelector<HTMLElement>(".gq-scroll") : board ? card.closest<HTMLElement>(".gb-panel") : root
    if (!root || !pane) continue
    // Measure the pane and its bottom controls once for this frame.
    const clip = visibleBox(pane)?.visible
    if (!clip || !visibleBox(card, clip.bottom)) continue
    let selector: string
    if (delivery) {
      if (!card.matches('.gb-win-item,.gq-page-live,.gchat-qrow[data-tier="live"]')) continue
      selector = detail ? ".jf-victory-hero" : board ? ".face,.gb-art-svg" : ".gchat-qrow-end"
    } else if (review) {
      selector = detail ? ".gq-journey" : board ? ".gb-row-art" : ".gchat-qrow-hit .gk-sigil"
    } else if (release) {
      selector = '[data-move="push"]'
      // The collapsed board row exposes the release action without a move id.
      if (board && card.dataset.row === "you" && card.dataset.needs === "true")
        selector += ',.gb-row-act [data-main-button]:not([data-move])'
    } else {
      selector = detail ? '.gq-journey [role="progressbar"]' : board ? ".gb-row-bar" : ".gchat-thin-bar"
    }
    for (const endpoint of card.querySelectorAll(selector)) {
      if (!pane.contains(endpoint) || endpoint.closest('[hidden],[inert],[data-hidden=true]')) continue
      if (release && endpoint.closest(':disabled,[aria-disabled=true],[aria-hidden=true]')) continue
      const box = visibleBox(endpoint, clip.bottom)
      if (!box) continue
      const priority = box.area + (route.view === surface ? 1e9 : 0)
      if (priority > score) {
        score = priority
        best = { surface, root, pane, card, endpoint, clip }
      }
    }
  }
  if (best) return best
  if (cards.length || delivery || ["quest", "chat", "board", "god"].includes(route.view)) return null
}
