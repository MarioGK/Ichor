/** Dependency edges stay in private storage. Public quests never contain the
 * other projects' names, numbers, IDs, briefs or the planning conversation. */
import { privateTable } from "../private-store.ts"
import { all, get } from "../store.ts"
import type { Kept } from "./kept.ts"

export type PlanRelease = { rows: { project: string; id: string; after: number[] }[] }
export const planRelease = (key: string) => privateTable<PlanRelease>("plan_release").get(key)

export const staging = (q: Kept) => !!q.planHold && !planRelease(q.planHold)
export const stagingMessage = "Wait for the complete plan to be saved before changing this quest."

/** A pending dependency is by global ID. Local quest numbers can coincide across workspaces. */
export function planNeeds(q: Kept) {
  return (all("quest") as Kept[]).some(other => {
    if (!other.planHold || other.id === q.id) return false
    const rows = planRelease(other.planHold)?.rows
    return rows?.find(row => row.id === other.id)?.after.some(i => {
      const before = rows[i]
      return before?.project === q.project && (before.id === q.id || before.id === q.part?.from)
    })
  })
}

export function planWait(q: Kept): string | undefined {
  if (!q.planHold) return
  const rows = planRelease(q.planHold)?.rows
  const entry = rows?.find(row => row.id === q.id && row.project === q.project)
  if (!rows || !entry) return "Waiting for the complete plan to be saved."
  for (const i of entry.after) {
    const before = rows[i]
    const earlier = before && get("quest", before.id)
    if (!earlier || earlier.project !== before.project || earlier.state !== "delivered" ||
        (earlier.part?.from === earlier.id && all("quest").some(o =>
          o.project === earlier.project && o.part?.from === earlier.id && o.state !== "delivered")))
      return "Waiting for a prerequisite to be delivered."
  }
}
