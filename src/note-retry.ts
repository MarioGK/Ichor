/** A retry cannot substitute a sender or turn shared words into an owner command. */
import type { Me } from "./auth.ts"
import { isOwnerNote } from "./decide.ts"
import { projectOwnerAuthor } from "./note-author.ts"
import { get } from "./store.ts"
import type { Message } from "./types.ts"

export function mayRetryNote(me: Me, m: Message) {
  const project = get("project", m.project)
  if (!project || project.archived || me.trying || m.other) return false
  if (me.owner && isOwnerNote(m)) return true
  if (m.ownerOnly || m.questChat || !m.by || (!me.owner && m.by !== me.id)) return false
  return projectOwnerAuthor(m.project, [m]) === m.by
}
