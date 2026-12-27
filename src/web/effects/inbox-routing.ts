import { eventReason } from "../../status.ts"
import { hasInbox } from "../decisions.ts"
import { liveSnapshot } from "../live.ts"
import { parseRoute } from "../routes.ts"
import { where } from "../where.ts"
import { MOMENT_INFO, wordsFor, type MomentDetail } from "./types.ts"

export function inboxCandidate(d: MomentDetail) {
  if (d.sample || (d.name !== "wound" && d.name !== "back" && d.name !== "stuck")) return false
  if (parseRoute(where()).at !== "inbox") return false
  const page = document.querySelector(".ib-page")
  return !!page && !page.closest('[hidden], [inert], [aria-hidden="true"], [data-hidden="true"]')
    && page.checkVisibility?.({ visibilityProperty: true }) !== false
}

export function inboxAccess(d: MomentDetail) {
  const live = liveSnapshot()
  const quest = live.quest.find(q => q.id === d.questId)
  if (!quest || (d.project && quest.project !== d.project)) return false
  const project = live.project.find(p => p.id === quest.project)
  return !!project && hasInbox(live.me, [project])
}

// The Inbox scene owns the caption and live region together. Keep the fallback
// for branches without Q25's captionFor/captionMs at this single boundary.
export function inboxCaption(d: MomentDetail & { stateLabel?: string; stateExplanation?: string }) {
  const state = d.stateLabel || MOMENT_INFO[d.name].label
  const title = d.questTitle?.replace(/\s+/g, " ").trim()
  const quest = ["Quest", d.questN === undefined ? "" : "#" + d.questN, title].filter(Boolean).join(" ")
  let explanation = wordsFor(d)
  if (d.name === "wound") {
    explanation = (d.count ?? 1) > 1 ? `The Angel found ${d.count} problems.` : "The Angel found a problem."
  } else if (d.name === "back") {
    explanation += " for repairs."
  } else if (d.name === "stuck") {
    explanation = d.stateExplanation || (d.why && eventReason({ at: 0, what: "stuck", why: d.why })) || "Work cannot continue."
  }
  const caption = `${quest} — ${explanation}`
  const words = (state + " " + caption).trim().split(/\s+/).length
  return { state, caption, durationMs: Math.max(4000, 1000 + Math.ceil(words * 1000 / 3)) }
}
