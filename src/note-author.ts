/** Who wrote a note, by the role that is saved now. The God's prompt, its turns and what it applies all ask here,
 *  so that none of them takes the kind of account (`User.role`) for the role in a project. */
import { projectRole } from "./access.ts"
import { get } from "./store.ts"
import type { Message, Project } from "./types.ts"

/** "global": the permanent owner of Ichor. "project": a current Owner of this one project. "member": every other person. */
export type NoteRole = "global" | "project" | "member"
export const NOTE_ROLE: Record<NoteRole, string> = { global: "the owner", project: "project Owner", member: "member" }

/** Nothing for another God and for an account that is not there. A note without an author is the owner's own. */
export function noteRole(m: Pick<Message, "by" | "project">): NoteRole | undefined {
  if (!m.by) return "global"
  if (get("project", m.by)) return
  const user = get("user", m.by)
  if (!user) return m.by === "owner" ? "global" : undefined
  if (user.role === "owner") return "global"
  return projectRole({ id: user.id, owner: false }, m.project) === "owner" ? "project" : "member"
}

/** The one current project Owner who wrote all of these notes directly. A single other note takes that away. */
export function projectOwnerAuthor(project: string, notes: readonly Message[]): string | undefined {
  const by = notes[0]?.by
  if (!by || get("project", project)?.archived || !notes.every(m => m.project === project && m.by === by && m.from === "you"
    && !m.other && !m.hops && !m.back && !m.wake && !m.todo && !m.habit && noteRole(m) === "project")) return
  return by
}

const nameOf = (id: string) => JSON.stringify((get("user", id)?.name ?? "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 80) || "Person")

/** Told on every turn of a shared chat: a thread that goes on still holds what was true before a promotion or a demotion. */
export function rolesLine(p: Project, notes: readonly Message[]): string | undefined {
  const now = get("project", p.id)
  if (!now?.members?.length) return
  const roles = new Map(notes.filter(m => m.from === "you" && m.by && !m.wake && !m.todo && !m.habit).map(m => [m.by!, noteRole(m)]))
  const say = [...roles].flatMap(([id, role]) => role === "project" ? [`${nameOf(id)} is a project Owner`] : role === "member" ? [`${nameOf(id)} is a Member`] : [])
  if ([...roles.values()].includes("global")) {
    const owners = (now.owners ?? []).filter(id => noteRole({ by: id, project: p.id }) === "project")
    if (owners.length) say.push(`project Owners here: ${owners.slice(0, 10).map(nameOf).join(", ")}`)
  }
  if (!say.length) return
  return `Saved roles now, in place of anything said earlier: ${say.join("; ")}.${[...roles.values()].includes("project")
    ? " Never tell a project Owner that they are not an Owner. \"The owner\" elsewhere in this prompt is the global owner, who alone keeps the global controls." : ""}`
}
