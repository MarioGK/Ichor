import type { Message } from "./types.ts"

/** The God read this entire request but has yet to prove where the work belongs. */
export const unassignedItem = (m: Message) => {
  const ledger = m.coverage, row = ledger?.items[0]
  return ledger && row && ledger.items.length === 1 && !ledger.remaining.length && !ledger.unlisted?.length
    && row.state === "pending" && row.reason === "No quest proposed" && !row.questId && row.quote === m.text
    ? row : undefined
}

/** The member projection shares only this status, never the original checkpoint. */
export function awaitingLink(m: Message) {
  return m.from === "you" && m.note === "open" && m.state === "failed" && !m.quest && !m.became
    && (m.awaitingLink === true || !!unassignedItem(m))
}
