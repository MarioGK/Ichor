import type { Route } from "../routes.ts"

/** The routed sheet takes precedence over the desktop default until this visit ends. */
export function citadelRoute(route: Route, projectId: string) {
  if (route.name !== "workspace-atlas" || route.id !== projectId || route.view !== "citadel") return null
  return {
    selection: { kind: "citadel" } as const,
    closeTo: `w/${encodeURIComponent(projectId)}`,
  }
}
