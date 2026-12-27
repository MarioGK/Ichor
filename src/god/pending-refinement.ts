import { localNumber } from "../conversation-target.ts"
import { isOwnerNote } from "../decide.ts"
import type { Project, Quest } from "../types.ts"
import { questChatRefinement } from "./apply-quest-chat.ts"
import { refinement, separateRequest } from "./refinement.ts"
import { freshAt, guest, MISSES, openNotes, otherGodNote } from "./shared.ts"
import { validSource } from "./targets.ts"

// A direct addition already names its quest, so a plain imperative suffices.
export function reviewAddition(text: string, n: number) {
  const request = refinement(text, [n])
  if (request.kind === "target") return request.n === n
  return request.kind === "new" && /^(?:please\s+)?(?:add|include|cover|support|fix|remove|replace)\s+/i.test(text)
    && !separateRequest(text)
}

// A verdict can arrive between Send and the God's decision. Wait only for
// actionable notes on this quest. The normal routing path still decides them.
export function pendingRefinement(p: Project, q: Quest) {
  return openNotes(p).some(m => {
    if (m.state === "failed" || (m.missed ?? 0) >= MISSES || m.wake || m.todo || m.habit ||
        m.other || m.hops || otherGodNote(m) || m.projectAnswerTo || !validSource(p, m)) return false
    if (m.questChat) return m.questChat === q.id && m.ownerOnly && m.by && isOwnerNote(m)
      && m.at >= freshAt(p) && questChatRefinement(m.text, q)
    if (!isOwnerNote(m) && !(guest(m) && p.members?.includes(m.by!))) return false
    if (m.about) return m.about === q.id && reviewAddition(m.text, q.n)
    if (m.re?.quest && m.re.quest !== q.id) return false
    const request = refinement(m.text, m.re?.quest ? [q.n] : [])
    if (request.kind !== "target" || request.n !== q.n || localNumber(p.id, q.n)?.id !== q.id) return false
    const cited = new Set(m.cites?.flatMap(c => c.quest ? [c.quest] : []))
    return cited.size !== 1 || cited.has(q.id)
  })
}
