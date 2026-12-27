import { inferStuckCause, openWait } from "../../status.ts"
import type { Quest } from "../../types.ts"
import { cathedralReviews } from "./cathedral-model.ts"
import type { JourneyLeg } from "./party-routes.ts"

export type JourneyState = {
  leg: JourneyLeg
  checkpoint: number
  held: boolean
  confirmed: boolean
  round: number
}

/** Checkpoints are fractions of the current road. The label still uses the original glance progress. */
export function journeyState(quest: Quest, progress: number, previous?: JourneyState): JourneyState {
  const round = quest.round ?? 0
  const state = quest.state === "paused" ? quest.before ?? "working" : quest.state
  const confirmed = quest.state === "delivered"
  const last = quest.events?.findLast(e => e.what === "passed" || e.what === "back" || e.what === "judge" ||
    e.what === "again" || e.what === "added" || e.what === "large")
  const current = last?.n === undefined || last.n === round
  const passed = last?.what === "passed" && current
  const held = !confirmed && (quest.state === "paused" || state === "posted" || state === "asking" ||
    (state === "judging" && passed && !quest.short) || state === "push?" || state === "stuck" || state === "stopped" || !!quest.wants || !!quest.wait ||
    !!quest.questions?.some(q => q.state === "open") || (!quest.anyway && !!quest.behind?.length) || openWait(quest).open)
  const at = (leg: JourneyLeg, checkpoint: number): JourneyState => ({ leg, checkpoint, held, confirmed, round })
  if (confirmed) return at("home", 1)
  if (state === "posted") return at("outbound", 0)

  const cause = state === "stuck" ? inferStuckCause(quest) : undefined
  const live = cause === "live" || (cause === "error" && quest.pushed !== undefined)
  const prior = previous?.round === round && !previous.confirmed ? previous : undefined

  // Release waits start at the Cathedral. A push and live checks are distinct milestones,
  // even when the pass has fallen out of the retained event history.
  if (state === "going" || state === "pushing" || state === "push?" || live || cause === "send" ||
      ((state === "judging" || state === "stuck" || state === "working") && (quest.short || passed))) {
    const checkpoint = state === "going" || live ? .8 : state === "pushing" || cause === "send" ? .6 : 0
    return at("home", held && prior?.leg === "home" ? prior.checkpoint : checkpoint)
  }

  if (state === "working" || state === "judging" || state === "stuck") {
    // The engine records the rejected round before advancing to the repair round.
    // A renewed review supersedes that return, even before its Angel starts.
    const returned = state !== "judging" && last?.what === "back" && (current || last.n === round - 1)
    const snapshot: Quest = state === quest.state ? quest : { ...quest, state }
    if (returned || cathedralReviews(quest.project, [snapshot], [])[0]?.state === "failed") return at("repair", 1)
    if (state === "judging" || (state === "stuck" && (quest.judge || (last?.what === "judge" && current)))) {
      return at("review", 1)
    }
  }

  if (held && prior) return at(prior.leg, prior.checkpoint)
  // buildProgress reaches .78 when all work is done, before the Angel takes over.
  const distance = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress / .78)) : 0
  return at("outbound", prior?.leg === "outbound" ? Math.max(prior.checkpoint, distance) : distance)
}
