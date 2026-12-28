import type { Quest } from "../../types.ts"
import { currentDestination, transitionLabel } from "./transition-label.ts"
import type { MomentDetail } from "./types.ts"

export function destinationMoment(m: MomentDetail) {
  return m.taskN === undefined && !["task", "vein", "level", "wound", "healed", "streak"].includes(m.name)
}

export function latestResult(previous: MomentDetail, incoming: MomentDetail) {
  return destinationMoment(previous) && !destinationMoment(incoming) ? previous : incoming
}

// Read the authorized projection again at launch, including after a failed attempt.
// A replacement never inherits a stale reason, task, approval or delivery receipt.
export function replayResult(m: MomentDetail, q: Quest | undefined, missed: boolean): MomentDetail | undefined {
  if (!m.questId) return m
  if (!q || q.id !== m.questId || (m.project && q.project !== m.project)) return
  const at = { questId: q.id, project: q.project, questTitle: q.title, questN: q.n }
  if (m.delivery && q.state === "delivered" && m.ended !== q.ended) return
  if ((missed || m.delivery) && destinationMoment(m)) {
    const current = currentDestination(q, m.stateLabel)
    if (transitionLabel(m) !== current.stateLabel || (m.delivery && current.name !== "delivered")) {
      // A delayed picture whose caption already entered chat is not a missed
      // transition. The newer live or reconnect event owns its own words.
      if (m.captionQueued) return
      // Only the unread delivery path can authorize a bloom.
      if (current.name === "delivered") return
      return { ...at, ...current, captionOnly: true, silent: true }
    }
    if (m.captionOnly) return { ...at, ...current, captionOnly: true, silent: true }
    if (m.name === "stuck" && !m.stateExplanation) return { ...m, ...at, why: q.why }
  }
  return { ...m, ...at }
}
