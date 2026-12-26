import { projectRole } from "./access.ts"
import { asksForSecret, SECRET_CHOICES, SECRET_NOTICE } from "./ask-risk.ts"
import { live, type Me } from "./auth.ts"
import { hideSecretReply, isOwnerNote } from "./decide.ts"
import { ownerOnlyMessage } from "./member-privacy.ts"
import { settlesAsk } from "./needs.ts"
import { looksSecret } from "./secret.ts"
import { all, get } from "./store.ts"

/** Call after resolving citations, synchronously with saving the reply. The saved message
 * is the settlement record. A later role change must never reopen the question. */
export function acceptProjectReply(me: Me, project: string, message: string, text: string, replyId: string): string | undefined {
  const ask = get("message", message)
  if (!ask || ask.project !== project) throw new Error("What you replied to is not here.")
  if (ask.from !== "god" || !ask.asks || ask.to || ask.question || ask.about || ask.suggest || ask.other) return
  if (ask.questChat || ownerOnlyMessage(ask)) {
    if (!me.owner) throw new Error("What you replied to is not here.")
    return
  }

  const actor = me.session && live(me.session)
  const p = get("project", project)
  if (!actor || actor.trying || me.trying || actor.id !== me.id || actor.owner !== me.owner ||
      !p || p.archived || ask.at < (p.fresh?.at(-1)?.at ?? 0) || projectRole(actor, project) !== "owner") {
    throw new Error("This question is unavailable.")
  }
  if (!text.trim() || text.length > 20_000) throw new Error("Write an answer first.")
  if (looksSecret(text) || hideSecretReply(project, text, message) ||
      (asksForSecret(ask.text) && !SECRET_CHOICES.some(choice => choice === text.trim()))) throw new Error(SECRET_NOTICE)

  const messages = all("message").filter(m => m.project === project)
  const byId = new Map(messages.map(m => [m.id, m]))
  if (!replyId || get("message", replyId)) throw new Error("This reply was already sent.")
  for (const m of messages) {
    // Include pre-existing global replies using the same settlement rule as Inbox.
    if (m.projectAnswerTo === message || (isOwnerNote(m) && byId.get("status-" + m.id)?.from !== "god" && settlesAsk(m, ask, byId))) {
      throw new Error("This question was already answered.")
    }
  }
  return message
}
