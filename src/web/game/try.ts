/** Pure helper for deriving a safe "Try it" target from a quest and its workspace. */
import type { Project, Quest } from "../../types.ts"
import { safeLink } from "../ui.tsx"

export type TryTarget = {
  url?: string
  host?: string
  place?: string
}

/** Derive a safe site URL & display host from q.look or project.live (stripping health-check suffixes). */
export function liveTryTarget(q: Quest, project?: Project): TryTarget {
  const place = q.look?.trim() || undefined
  const urlInLook = place?.match(/https?:\/\/[^\s)>"'`]+/i)?.[0]
  const rawUrl = urlInLook ?? project?.live?.trim()
  const safe = safeLink(rawUrl)
  if (!safe) return { place }
  try {
    const u = new URL(safe)
    if (!urlInLook && /^\/(?:health(?:\/(?:ready|live))?|healthz|status|ready|version|api\/health)\/?$/i.test(u.pathname)) {
      u.pathname = "/"
      u.search = ""
      u.hash = ""
    }
    const cleanUrl = u.toString().replace(/\/$/, "")
    const host = u.host + (u.pathname !== "/" ? u.pathname.replace(/\/$/, "") : "")
    return { url: cleanUrl, host, place }
  } catch {
    return { url: safe, host: safe.replace(/^https?:\/\//i, ""), place }
  }
}
