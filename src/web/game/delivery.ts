import type { Quest } from "../../types.ts"

/** A finished answer or repository-only change cannot earn a Live badge or scene. */
export function confirmedDelivery(q: Quest, live?: string) {
  return q.state === "delivered" && Number.isFinite(q.ended) && !!live && !q.report && !q.broke && !q.undo
}

export function deliveryLabel(q: Quest, live?: string) {
  return q.report ? "Answered" : confirmedDelivery(q, live) ? "Live" : "Delivered"
}
