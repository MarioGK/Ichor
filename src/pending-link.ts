import type { Message } from "./types.ts"

export const unassignedItem = (m: Message) => {
  const ledger = m.coverage, row = ledger?.items[0]
  return ledger && row && ledger.items.length === 1 && !ledger.remaining.length && !ledger.unlisted?.length
    && row.state === "pending" && row.reason === "No quest proposed" && !row.questId && row.quote === m.text
    ? row : undefined
}

export function awaitingLink(m: Message) {
  return m.from === "you" && m.note === "open" && m.state === "failed" && !m.quest && !m.became
    && (m.awaitingLink === true || !!unassignedItem(m))
}
