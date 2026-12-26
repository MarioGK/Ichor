import { privateTable } from "./private-store.ts"
import type { Quest } from "./types.ts"

// Load on demand because the public and private stores initialize each other.
const numbers = () => privateTable<{ highest: number }>("quest_numbers")

function highestAssigned() {
  const highest = numbers().get("global")?.highest ?? 0
  if (!Number.isSafeInteger(highest) || highest < 0) throw new Error("Invalid stored quest number.")
  return highest
}

/** Imported quests may predate the counter. Reserve their numbers before removing them. */
export function rememberQuestNumber(n: number | undefined) {
  if (n !== undefined && Number.isSafeInteger(n) && n > highestAssigned()) numbers().set("global", { highest: n })
}

/** One sequence for all workspaces, including archives. Keep allocation and save synchronous. */
export function nextQuestNumber(quests: Iterable<Quest>) {
  let highest = highestAssigned()
  for (const q of quests) {
    if (Number.isInteger(q.n) && q.n > highest) highest = q.n
  }
  if (highest >= Number.MAX_SAFE_INTEGER) throw new Error("No safe quest number remains.")
  numbers().set("global", { highest: highest + 1 })
  return highest + 1
}
