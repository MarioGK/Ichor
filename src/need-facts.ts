/** What the fields of a quest say about waiting for a person. Only sums: no store, no DOM. */
import type { Quest } from "./types.ts"

/** The stopped quests that this one still waits for. */
export function behindStoppedNums(q: Pick<Quest, "state"> & Partial<Pick<Quest, "anyway" | "behind" | "behindStopped">>): number[] {
  if (q.state !== "planning" && q.state !== "working") return []
  if (q.anyway || !q.behind?.length || !q.behindStopped?.length) return []
  const behindSet = new Set(q.behind)
  return [...new Set(q.behindStopped)].filter(n => Number.isFinite(n) && behindSet.has(n)).sort((a, b) => a - b)
}

/** When a person last had a say in it. */
export function personAt(q: Quest): number {
  let best = -1
  for (const e of q.events ?? []) {
    if (e.what === "go" || e.what === "added" || e.what === "resumed") {
      if (e.at > best) best = e.at
    }
  }
  return best >= 0 ? best : q.at
}
