import { needsYou } from "../../needs.ts"
import type { Fresh, Message, Quest } from "../../types.ts"

export type FreshView = {
  archived: boolean
  showBefore: boolean
  jump?: { messageId?: string; questId?: string }
  fetched?: boolean
}

/** Supplemental documents can answer a dialog or show a decision without
 * filling the gap between them and the oldest page we actually fetched. */
export function freshChat(
  messages: readonly Message[],
  quests: readonly Quest[],
  lines: readonly Fresh[],
  since: number,
  canAct: boolean,
  owner: boolean,
  { showBefore, jump, fetched, archived }: FreshView,
) {
  const latest = lines.at(-1)
  const pending = new Set(latest && canAct && !archived ? quests.filter(needsYou).map(q => q.id) : [])
  const suggestion = (m: Message) => !!latest && owner && !archived && m.suggest?.state === "open"
  // A capped targeted reply can reach the hit without closing the gap.
  const inPage = (m: Message) => m.at >= since || (fetched && m.id === jump?.messageId)
  const page = messages.filter(inPage)
  const lastAt = new Map<string, number>()
  for (const m of page) if (m.quest) lastAt.set(m.quest, Math.max(lastAt.get(m.quest) ?? 0, m.at))
  const questAt = (q: Quest) => lastAt.get(q.id) ?? q.at ?? Number.MAX_SAFE_INTEGER

  const target = jump?.messageId ? messages.find(m => m.id === jump.messageId)
    : jump?.questId ? quests.find(q => q.id === jump.questId) : undefined
  const decision = !!target && ("from" in target ? suggestion(target) : pending.has(target.id))
  const targetAt = target && ("from" in target ? target.at : questAt(target))
  const reveal = showBefore || (!!jump && !decision && (targetAt === undefined || targetAt < (latest?.at ?? 0)))
  const cut = latest && !reveal ? latest.at : 0
  const localBefore = !!latest && (page.some(m => m.at < latest.at)
    || quests.some(q => questAt(q) >= since && questAt(q) < latest.at && !pending.has(q.id)))

  return {
    messages: messages.filter(m => (inPage(m) && m.at >= cut) || suggestion(m)),
    quests: cut ? quests.filter(q => questAt(q) >= cut || pending.has(q.id)) : quests,
    fresh: !latest ? [] : cut ? [latest] : lines.filter(f => f.at >= since || f.id === latest.id),
    pending,
    cut,
    localBefore,
    decisionJump: !!cut && decision,
  }
}
