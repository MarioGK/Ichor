import { deletedQuests } from "./deleted-quests.ts"
import { privateTable } from "./private-store.ts"
import type { Quest } from "./types.ts"

// Load on demand because the public and private stores initialize each other.
const numbers = () => privateTable<{ highest: number }>("quest_numbers")
// The old "global" row has no project attribution. Leave it untouched.
const key = (project: string) => `project:${project}`

function highestAssigned(project: string) {
  const row = numbers().get(key(project))
  if (!row) return 0
  if (!Number.isSafeInteger(row.highest) || row.highest < 0) throw new Error("Invalid stored quest number.")
  return row.highest
}

/** Imported quests may predate the counter. Reserve their numbers before removing them. */
export function rememberQuestNumber(q: Quest | undefined): void {
  if (!q || typeof q.project !== "string" || !Number.isSafeInteger(q.n)) return
  if (q.n > highestAssigned(q.project)) numbers().set(key(q.project), { highest: q.n })
}

/** Include archived history and deletions that predate project counters. Reserve synchronously. */
export function nextQuestNumber(project: string, quests: Iterable<Quest>): number {
  let highest = highestAssigned(project)
  function include(q: Pick<Quest, "project" | "n">) {
    if (q.project === project && Number.isInteger(q.n) && q.n > highest) highest = q.n
  }
  for (const q of quests) include(q)
  for (const q of deletedQuests().all()) include(q)
  if (highest >= Number.MAX_SAFE_INTEGER) throw new Error("No safe quest number remains.")
  numbers().set(key(project), { highest: highest + 1 })
  return highest + 1
}
