import { openNeeds, type Need } from "../needs.ts"
import { isOwner } from "../rights.ts"
import type { Message, Project, Quest, User } from "../types.ts"

export function hasInbox(me: User | undefined, projects: readonly Project[]) {
  return isOwner(me) || (me?.role === "member" && projects.some(p => p.projectOwner && !p.archived))
}

export function inboxNeeds(me: User | undefined, projects: readonly Project[], needs: readonly Need[]) {
  if (isOwner(me)) return [...needs]
  const owned = new Set(projects.filter(p => p.projectOwner && !p.archived).map(p => p.id))
  return needs.filter(n => me?.role === "member" && n.project && owned.has(n.project) &&
    (n.kind === "ready" || (n.kind === "question" && (n.question || n.message))))
}

export function openGodQuestion(me: User | undefined, projects: Project[], users: User[], messages: Message[], note: Message) {
  return !!me && me.role !== "guest" && projects.some(p => p.id === note.project && !p.archived) &&
    openNeeds({ projects, users, quests: [], messages: messages.filter(m => m.project === note.project && m.questChat === note.questChat),
      member: isOwner(me) ? undefined : me?.id }).some(n => n.kind === "question" && n.message === note.id)
}

// Local outbox metadata only. The wire reply still contains just the message ID.
export function questionVersion(note: Message) {
  // Keep the question and its choices out of persistent reply metadata.
  const fields: unknown[] = [note.project, note.at, note.to, note.text, note.answers]
  // Keep existing drafts valid when neither chat scope nor a suggestion was recorded.
  if (note.questChat || note.suggestion) fields.push(note.questChat, note.suggestion)
  const source = JSON.stringify(fields)
  let hash = 2166136261
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619)
  return note.at + "/" + hash
}

export function canAnswerQuest(me: User | undefined, project: Project | undefined, quest: Quest | undefined, id: string | undefined) {
  return !!me && !!project && !project.archived && !!quest && quest.project === project.id &&
    (isOwner(me) || (me.role === "member" && !!project.projectOwner && !!quest.may)) &&
    !["paused", "delivered", "stopped"].includes(quest.state) &&
    !!quest.questions?.some(question => question.id === id && question.state === "open")
}
