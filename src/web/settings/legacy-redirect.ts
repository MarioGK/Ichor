/** Safe redirects from removed Settings pages to their active replacements. */
import type { Place, Role } from "./tab.ts"

/** Returns an internal hash destination (without `#`) when a Settings tab has been removed. */
export function redirectLegacySettingsTab(
  place: Place,
  tab: string | undefined,
  space: string | undefined,
  role: Role,
): string | undefined {
  if (place === "ichor" && tab === "about") {
    return role === "owner" ? "servers" : "settings"
  }
  if (place === "ichor" && tab === "rent") {
    return role === "owner" ? "servers" : "settings"
  }
  if (place === "god" && tab === "rent") {
    if (role === "owner") return "servers"
    return space ? `w/${encodeURIComponent(space)}/setup` : "settings"
  }
  return undefined
}
