import type { Me } from "./auth.ts"
import { mediaUnavailable } from "./media-read.ts"
import { inTrash } from "./project-trash.ts"
import { mayRead } from "./shared.ts"
import { lookupMedia } from "./store.ts"
import type { Media } from "./types.ts"

export type MediaRouteResult = { status: "found"; doc: Media } | { status: "missing" } | { status: "unavailable" }

/** Loads a lazy media row, rechecks the caller's live access, and keeps storage outages distinct from absence. */
export async function lookupMediaRoute(me: Me | undefined, id: string): Promise<MediaRouteResult> {
  const result = await lookupMedia(id)
  if (result.status === "unavailable") return { status: "unavailable" }
  if (result.status !== "found" || inTrash(result.doc.project)) return { status: "missing" }
  return !me || mayRead(me, result.doc.id) ? { status: "found", doc: result.doc } : { status: "missing" }
}

export function mediaRouteResponse(result: Exclude<MediaRouteResult, { status: "found" }>): Response {
  return result.status === "unavailable" ? mediaUnavailable() : Response.json({ wrong: "Nothing here." }, { status: 404 })
}
