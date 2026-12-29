import { buildsOnNumbers } from "./first.ts"
import type { Need } from "./needs.ts"
import type { Message, Quest } from "./types.ts"

function unique<T>(items: readonly T[], key: (item: T) => string | number) {
  const index = new Map<string | number, T | undefined>()
  for (const item of items) index.set(key(item), index.has(key(item)) ? undefined : item)
  return index
}

const open = (q: Quest) => q.state !== "delivered" && q.state !== "stopped" && !q.joined

/** Inputs are the viewer's current documents. The server also runs this against
 * unredacted dependencies before accepting or projecting a reminder. */
export function questSnoozeTargets(need: Need, quests: readonly Quest[], messages: readonly Message[]): Quest[] {
  if (need.kind !== "question" || !need.project) return []
  const local = quests.filter(q => q.project === need.project)
  const ids = unique(local, q => q.id), numbers = unique(local, q => q.n)
  const chat = messages.filter(m => m.project === need.project && !m.wake)
  const byMessage = unique(chat, m => m.id)
  const links = new Set<string>()
  const add = (id?: string) => { if (id && ids.get(id)) links.add(id) }
  const byNumber = (n?: number) => n && Number.isSafeInteger(n) && n > 0 ? numbers.get(n) : undefined
  const source = need.quest ? ids.get(need.quest) : undefined
  let request: Message | undefined
  if (need.message) {
    request = byMessage.get(need.message)
    if (need.quest || need.question || !request || request.at !== need.at || request.from !== "god" ||
        !request.asks || request.question || need.key !== "ask:" + request.id) return []
  } else {
    if (!source || !open(source) || source.state === "paused" || byNumber(source.n) !== source ||
        !need.question || need.key !== source.id + ":question:" + need.question) return []
    const items = source.questions?.filter(x => x.id === need.question)
    if (items?.length !== 1 || items[0]?.at !== need.at || items[0].state !== "open" || items[0].repeat) return []
    const cardId = "ask-" + need.question
    request = byMessage.get(cardId)
    if (byMessage.has(cardId) && (!request || request.quest !== source.id || request.question !== need.question ||
        request.from !== "god" || !request.asks || request.other || request.to || request.about)) return []
    for (const q of local) {
      if (source.campaign?.id && source.campaign.id === q.campaign?.id) add(q.id)
      if (source.part?.from && (source.part.from === q.part?.from || source.part.from === q.id)) add(q.id)
      if (q.part?.from === source.id || byNumber(q.rest?.quest) === source || byNumber(q.laterQuest) === source) add(q.id)
    }
    for (const n of [...(source.after ?? []), ...(source.behind ?? []), source.laterQuest]) add(byNumber(n)?.id)
  }

  // Only follow explicit outcomes and references on the request or its originating notes.
  function outcomes(m: Message) {
    if (m.quest && m.became?.quest && m.quest !== m.became.quest) return
    add(m.quest)
    add(m.questChat)
    add(m.notice?.quest)
    add(m.became?.quest)
    for (const also of m.became?.also ?? []) add(also.quest)
    if (m.from === "you") add(m.about)
    for (const q of local) if (q.notes?.includes(m.id)) add(q.id)
  }
  function linked(m: Message) {
    outcomes(m)
    for (const ref of [m.re, ...(m.cites ?? [])]) {
      if (!ref || ref.project !== undefined && ref.project !== need.project) continue
      if (!ref.message) { add(ref.quest); continue }
      const original = byMessage.get(ref.message)
      if (!original || ref.quest && ref.quest !== original.quest ||
          "sourceAt" in ref && ref.sourceAt !== undefined && ref.sourceAt !== original.at) continue
      outcomes(original)
    }
  }
  if (request) {
    linked(request)
    for (const m of chat) if (m.became?.replyId === request.id && byMessage.get(m.id) === m) linked(m)
  }
  for (const id of source?.notes ?? []) {
    const note = byMessage.get(id)
    if (note) linked(note)
  }

  // Engine-inferred waits may veto a choice, never create a link. A missing
  // or ambiguous prerequisite cannot prove that a path is safe.
  const rests = new Map<number, number[]>()
  for (const q of local) if (q.rest?.quest && open(q)) {
    const prior = rests.get(q.rest.quest) ?? []
    prior.push(q.n)
    rests.set(q.rest.quest, prior)
  }
  const safe = new Map<Quest, boolean>()
  function independent(q: Quest): boolean {
    if (q === source || !open(q) || ids.get(q.id) !== q || byNumber(q.n) !== q) return false
    if (safe.has(q)) return safe.get(q)!
    safe.set(q, false)
    const waits = new Set([...(q.after ?? []), ...(q.behind ?? []), ...(q.behindOwner ?? []),
      ...(q.behindStopped ?? []), ...(q.behindStuck ?? []), ...(rests.get(q.n) ?? [])])
    if (!q.anyway && !q.small) for (const n of buildsOnNumbers(q)) {
      const other = byNumber(n)
      if (!other && numbers.has(n)) return false
      if (other && open(other) && !other.small) waits.add(n)
    }
    for (const n of waits) {
      const other = byNumber(n)
      if (!other || other.state !== "delivered" && !independent(other)) return false
    }
    safe.set(q, true)
    return true
  }
  return local.filter(q => links.has(q.id) && independent(q))
}
