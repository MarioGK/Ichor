import { privateTable, type PrivateTable } from "./private-store.ts"
import { all, get } from "./store.ts"
import type { Docs, Kind, Project } from "./types.ts"

export const TRASH = "deleted_projects"
export type Trashed = { name: string; at: number; by: string;  archived: number }

let table: PrivateTable<Trashed> | undefined
export const trash = () => table ??= privateTable<Trashed>(TRASH)

export const inTrash = (project: string | undefined) => !!project && trash().has(project)
export const shownProjects = (): Project[] => all("project").filter(p => !inTrash(p.id))

export function projectOf(kind: Kind, doc: Docs[Kind]): string | undefined {
  if (kind === "project") return doc.id
  if (kind === "task") return get("quest", (doc as Docs["task"]).quest)?.project
  const project = (doc as { project?: unknown }).project
  return typeof project === "string" ? project : undefined
}
export const hiddenDoc = (kind: Kind, doc: Docs[Kind]) => inTrash(projectOf(kind, doc))
export const trashMark = () => trash().entries().map(([id, x]) => `${id}:${x.at}`).sort().join()
