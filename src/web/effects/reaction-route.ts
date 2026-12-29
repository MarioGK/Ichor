import { projectHeard, questHeard } from "../live.ts"
import { parseRoute } from "../routes.ts"
import { where } from "../where.ts"
import { currentDestination } from "./transition-label.ts"
import { confirmed, contextual } from "./impact-route.ts"
import { visibleBox } from "./places.ts"
import { prefs, reducedMotion } from "./prefs.ts"
import { whenNamed } from "./reaction-caption.ts"
import { startQuestReaction } from "./quest-reaction.ts"
import type { MomentDetail } from "./types.ts"

export function authorizedReaction(d: MomentDetail) {
  if (!d.reaction || d.sample || !d.project || !d.questId || !projectHeard(d.project)) return
  const route = parseRoute(where())
  if (route.at === "w" && route.id !== d.project) return
  const q = questHeard(d.questId)
  if (!q || q.project !== d.project) return
  if (d.delivery && (q.state !== "delivered" || q.ended !== d.ended || q.undo || q.broke)) return
  if (d.reaction === "assignment" && d.leaderId && q.hero !== d.leaderId) return
  if (d.reaction !== "arrival" && d.taskN === undefined && d.stateLabel && !d.delivery &&
      currentDestination(q, d.stateLabel).stateLabel !== d.stateLabel) return
  return q
}

const hidden = '[hidden],[inert],[aria-hidden=true],[data-hidden=true],[data-motion-caption],[data-effect-caption]'
export function reactionCard(d: MomentDetail) {
  const q = authorizedReaction(d)
  if (!q) return
  const route = parseRoute(where())
  const cards = document.querySelectorAll<HTMLElement>(
    `[data-quest="${CSS.escape(q.id)}"]:is(.gb-row,.gb-win-item,.gq-page,.gchat-qrow,.gchat-qcard)`)
  let best: HTMLElement | undefined, score = -1
  for (const card of cards) {
    if (card.dataset.quest !== q.id || card.dataset.state !== q.state || card.closest(hidden)) continue
    const surface = card.matches(".gq-page") ? "quest" : card.closest(".gb-root") ? "board" : "chat"
    if (surface === "quest" && route.view === "quest" && route.quest !== q.id) continue
    const box = visibleBox(card)
    if (!box) continue
    const priority = box.area + (route.view === surface ? 1e9 : 0)
    if (priority > score) { best = card; score = priority }
  }
  return best
}

// The renderer owns frame timing. Keep only a bounded watch for a recycled
// row, access changes or a notice replaced in place by the chat presenter.
const active = new Map<string, { detail: MomentDetail; stop: () => void }>()
let generation = 0
export function cancelReactions() {
  generation++
  for (const item of active.values()) item.stop()
}

export function supersede(d: MomentDetail) {
  const old = d.questId && active.get(d.questId)
  if (!old) return false
  if (keepArrival(old.detail, d) || keepMilestone(old.detail, d)) return true
  old.stop()
  return false
}

// The task feed can follow a quest transition before React commits its card.
// Decide from live facts here. The renderer still validates the endpoint on every frame.
export function keepMilestone(first: MomentDetail | undefined, next: MomentDetail) {
  if (!first || first.captionOnly || !next.captionOnly || next.taskN === undefined ||
      (next.reaction !== "status" && next.reaction !== "progress" && next.reaction !== "assignment") ||
      first.questId !== next.questId || first.project !== next.project || !contextual(first)) return false
  const q = authorizedReaction(first)
  if (!q) return false
  if (first.name === "delivered" || first.name === "live") return confirmed(first)
  if (first.name === "asks") return q.state === "push?" && !q.wants
  if (first.name === "judge") return q.state === "judging"
  // Restarting the completed part itself invalidates its completion.
  return q.state === "working" && first.taskN !== next.taskN
}

export function keepArrival(first: MomentDetail, next: MomentDetail) {
  return first.reaction === "arrival" && first.questId === next.questId && first.project === next.project &&
    (next.reaction === "planning" || next.reaction === "assignment")
}

export function playingReaction() {
  return active.values().next().value?.detail.name
}

export function reactOnNotice(d: MomentDetail) {
  if (!d.reaction || !d.questId || !authorizedReaction(d)) return
  const version = generation
  whenNamed(d, id => {
    if (generation !== version) return
    let tries = 0
    const lookup = () => {
      if (generation !== version || !eligible(d) || active.has(d.questId!)) return
      const node = document.querySelector<HTMLElement>(`[data-effect-caption][data-occurrence="${id}"]`)
      if (node && node.dataset.occurrence === String(id) && node.dataset.quest === d.questId && node.dataset.moment === d.name &&
          !node.closest('[hidden],[inert],[aria-hidden=true],[data-paused=true]') && visibleBox(node)) {
        paintReaction(d, node, id)
      } else if (++tries < 6) requestAnimationFrame(lookup)
    }
    requestAnimationFrame(lookup)
  })
}

function eligible(d: MomentDetail) {
  return !document.hidden && document.hasFocus() && prefs().strength !== "none" && authorizedReaction(d)
}

export function paintReaction(d: MomentDetail, target: HTMLElement, noticeId?: number) {
  const id = d.questId!
  active.get(id)?.stop()
  const still = reducedMotion()
  const paintedState = target.dataset.state
  const dispose = startQuestReaction(d, target, !!noticeId)
  let timer: ReturnType<typeof setTimeout>
  const stop = () => {
    clearTimeout(timer)
    active.delete(id)
    dispose()
  }
  const deadline = performance.now() + 1800
  const watch = () => {
    const q = eligible(d)
    if (!q || still !== reducedMotion() || performance.now() >= deadline) return stop()
    if (target.dataset.quest !== id || !visibleBox(target) ||
        (noticeId ? target.dataset.occurrence !== String(noticeId) || target.dataset.paused === "true"
          : target.dataset.state !== q.state || target.closest(hidden))) {
      stop()
      // A claim can replace a queued row with a running one. Its arrival
      // already painted, so don't restart it on the stale queued caption.
      const moved = d.reaction === "arrival" && paintedState !== q.state
      if (!noticeId && !moved) reactOnNotice(d)
      return
    }
    if (!target.hasAttribute("data-reaction")) return stop()
    timer = setTimeout(watch, 60)
  }
  active.set(id, { detail: d, stop })
  timer = setTimeout(watch, 60)
}
