import { get } from "../store.ts"
import type { Quest } from "../types.ts"
import { tellChat } from "../waits.ts"
import type { Kept } from "./kept.ts"

export const HOPS = 3

/** Keep the longest incoming route per God even after its notes leave the chat. */
export function requesterRoutes(project: string, notes: string[] = [], saved?: Kept["requesterHops"]): Pick<Kept, "requesterHops"> {
  const routes = { ...saved }
  for (const id of notes) {
    const m = get("message", id)
    if (!m?.by || m.project !== project || m.by === project || !get("project", m.by)) continue
    routes[m.by] = Math.min(HOPS, Math.max(routes[m.by] ?? 0, m.hops ?? 0))
  }
  return Object.keys(routes).length ? { requesterHops: routes } : {}
}

export function reportRequesters(q: Quest, event: string, text: string): void {
  const kept = q as Kept
  const { requesterHops } = requesterRoutes(q.project, kept.notes, kept.requesterHops)
  for (const id of new Set([q.by, ...(q.also ?? [])])) {
    if (!id || id === q.project || !get("project", id)) continue
    const key = event === "delivered"
      ? id === q.by ? `told-${q.id}` : `told-${q.id}-${id}`
      : `told-${q.id}-${event}-${id}`
    // Unknown and exhausted routes still get a terminal chat line, never a new wish.
    const hops = Math.min(HOPS, (requesterHops?.[id] ?? HOPS) + 1)
    tellChat(key, id, text, { other: q.project, by: q.project, back: true, hops })
  }
}
