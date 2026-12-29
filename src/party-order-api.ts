import { no } from "./asked.ts"
import { setProject } from "./orders/project.ts"
import { runWithOwnerApi } from "./owner-action.ts"
import { shownProjects } from "./project-trash.ts"
import type { Project } from "./types.ts"

export function partyOrderApi(r: Request, selected?: Project, patch?: Record<string, unknown>) {
  const refs = new URL(r.url).searchParams.getAll("project")
  const ref = refs[0]
  if (refs.length !== 1 || !ref?.trim()) return no("Supply one project ID or exact workspace name.")

  // apiRoute takes the first matching name. Recheck uniqueness and identity after reading the body.
  const projects = shownProjects()
  const exact = projects.find(p => p.id === ref)
  const matches = exact ? [exact] : projects.filter(p => p.name === ref)
  if (matches.length > 1) return Response.json({ wrong: "Several workspaces have this name. Use the workspace ID." }, { status: 409 })
  const project = matches[0]
  if (!project || project.id !== selected?.id) return Response.json({ wrong: "There is no such workspace." }, { status: 404 })

  const reply = (p: Project) => Response.json({ project: p.id, partyOrder: p.partyOrder ?? "auto" })
  if (!patch) return reply(project)
  if (Object.keys(patch).length !== 1 || !Object.hasOwn(patch, "partyOrder")) return no("Send only partyOrder.")
  return reply(runWithOwnerApi(r, "project", { project: project.id }, () =>
    setProject({ id: project.id, partyOrder: patch.partyOrder })))
}
