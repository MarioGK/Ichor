import type { Quest } from "./types.ts"

// A display key only. Git and the guarded page check authorize the release.
// Bind the badge to the configured address without copying its query into a quest.
function targetRef(live: string) {
  let hash = 2166136261
  for (let i = 0; i < live.length; i++) hash = Math.imul(hash ^ live.charCodeAt(i), 16777619)
  return hash >>> 0
}

export function liveProof(commit: string | undefined, at: number, live: string) {
  if (!live || !commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return
  return { commit, at, target: targetRef(live) }
}

/** A repository push or a newly configured address alone cannot certify a delivery. */
export function confirmedDelivery(q: Quest, live?: string | boolean): boolean {
  const proof = q.liveProof
  return !!live && !!proof && q.state === "delivered" && !q.report && !q.broke && !q.undo &&
    Number.isFinite(q.ended) && proof.at === q.ended && !!q.commit && q.commit === proof.commit &&
    (typeof live !== "string" || proof.target === targetRef(live))
}

export function deliveryLabel(q: Quest, live?: string | boolean) {
  return q.report ? "Answered" : confirmedDelivery(q, live) ? "Live" : "Delivered"
}

export function deliveryOutcome(q: Quest, live?: string) {
  return q.report ? "was answered" : confirmedDelivery(q, live) ? "is live" : "was delivered"
}
