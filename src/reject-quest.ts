import type { Quest } from "./types.ts"

type Candidate = Partial<Pick<Quest, "state" | "pushed" | "may">>
export function canRejectQuest<Q extends Candidate>(q: Q): q is Q & Pick<Quest, "state"> {
  return !!q.state && !q.may && !q.pushed && ["posted", "planning", "asking", "working", "judging", "push?", "paused", "stuck"].includes(q.state)
}

export function canRejectPlan(q: Quest) {
  return canRejectQuest(q) && (q.state === "posted" || q.state === "planning" || q.state === "asking")
}
