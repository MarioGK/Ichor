/** Which projects the owner deleted. Only a private marker: every record stays stored and archived, so it can come back. */
import { privateTable, type PrivateTable } from "./private-store.ts"
import { all, get } from "./store.ts"
import type { Docs, Kind, Project } from "./types.ts"

export const TRASH = "deleted_projects"
export type Trashed = { name: string; at: number; by: string; /** Since when it was archived. */ archived: number }

// The stores import each other while they start, so the table opens on first use, as in deleted-quests.ts.
let table: PrivateTable<Trashed> | undefined
export const trash = () => table ??= privateTable<Trashed>(TRASH)

export const inTrash = (project: string | undefined) => !!project && trash().has(project)
/** Every project that is still there for people. */
export const shownProjects = (): Project[] => all("project").filter(p => !inTrash(p.id))

/** The project that a document belongs to. */
export function projectOf(kind: Kind, doc: Docs[Kind]): string | undefined {
  if (kind === "project") return doc.id
  if (kind === "task") return get("quest", (doc as Docs["task"]).quest)?.project
  const project = (doc as { project?: unknown }).project
  return typeof project === "string" ? project : undefined
}
export const hiddenDoc = (kind: Kind, doc: Docs[Kind]) => inTrash(projectOf(kind, doc))
/** Changes whenever something is deleted or put back, so that a returning page starts from a full view. */
export const trashMark = () => trash().entries().map(([id, x]) => `${id}:${x.at}`).sort().join()
