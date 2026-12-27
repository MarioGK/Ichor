import { hasInbox } from "../decisions.ts"
import { liveSnapshot, projectHeard, questHeard } from "../live.ts"
import { parseRoute } from "../routes.ts"
import { where } from "../where.ts"
import { captionFor, captionMs, questPhrase } from "./captions.ts"
import { MOMENT_INFO, type MomentDetail } from "./types.ts"

export function inboxCandidate(d: MomentDetail) {
  if (d.sample || (d.name !== "wound" && d.name !== "back" && d.name !== "stuck")) return false
  if (parseRoute(where()).at !== "inbox") return false
  const page = document.querySelector(".ib-page")
  return !!page && !page.closest('[hidden], [inert], [aria-hidden="true"], [data-hidden="true"]')
    && page.checkVisibility?.({ visibilityProperty: true }) !== false
}

export function inboxAccess(d: MomentDetail) {
  const live = liveSnapshot()
  const quest = d.questId && questHeard(d.questId)
  if (!quest || !projectHeard(quest.project) || (d.project && quest.project !== d.project)) return false
  const project = live.project.find(p => p.id === quest.project)
  return !!project && hasInbox(live.me, [project])
}

// Prefer the destination captured at event time. A recovery transition can
// reuse the stuck artwork without saying the quest is still stuck.
export function inboxCaption(d: MomentDetail & { stateLabel?: string; stateExplanation?: string }) {
  const state = d.stateLabel || MOMENT_INFO[d.name].label
  const caption = d.stateExplanation
    ? `${questPhrase(d)} — ${d.stateExplanation}`
    : captionFor(d)
  return { state, caption, durationMs: captionMs(state + " " + caption) }
}
