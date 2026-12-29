import { inTrash, shownProjects } from "./project-trash.ts"
import { all, get } from "./store.ts"
import type { Quest } from "./types.ts"

type Resolution = Quest | { status: 400 | 404 | 409; why: string } | undefined

/** Resolve against all stored workspaces, including archived ones, but no deleted ones. Only a missing selector means all. */
export function resolveQuest(ref: string, params: URLSearchParams): Resolution {
  const selectors = params.getAll("project")
  let project: string | undefined
  if (selectors.length) {
    const name = selectors[0]
    if (selectors.length !== 1 || !name?.trim()) return { status: 400, why: "Supply one project ID or exact workspace name." }
    project = inTrash(name) ? undefined : get("project", name)?.id
    if (!project) {
      const matches = shownProjects().filter(p => p.name === name)
      if (matches.length > 1) return { status: 409, why: "Several workspaces have this name. Use ?project=<workspace ID>." }
      if (!matches.length) return { status: 404, why: "There is no such workspace." }
      project = matches[0]!.id
    }
  }

  const exact = get("quest", ref)
  const inScope = (q: Quest) => !inTrash(q.project) && (project === undefined || q.project === project)
  // Even a decimal ID stays an ID when it belongs to a different workspace.
  if (exact) return inScope(exact) ? exact : undefined
  if (!/^\d+$/.test(ref)) return
  const n = Number(ref)
  const matches = all("quest").filter(q => q.n === n && inScope(q))
  if (matches.length > 1) return { status: 409, why: project === undefined
    ? "Several quests have this number. Use ?project=<workspace ID or exact name> or the quest ID."
    : "Several quests in this project have this number. Use the quest ID." }
  return matches[0]
}
