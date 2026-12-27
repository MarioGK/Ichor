import { dependencyGroup, orderGroup, type FirstQuest } from "./first.ts"

/** Move a workspace's choice and its prerequisites into its own earliest slots.
 * The global override has already been taken out of the ordinary queue. */
export function projectOrder<T extends FirstQuest & { projectFirst?: boolean }>(queue: T[], all: readonly T[]): T[] {
  if (!all.some(q => q.projectFirst)) return queue
  const ordered = queue.slice()
  for (const marked of all) {
    if (!marked.projectFirst || marked.archived || marked.state === "stopped" || marked.state === "delivered") continue
    const local = queue.filter(q => q.project === marked.project)
    if (local.length < 2) continue
    const { groupIds } = dependencyGroup(marked, all)
    const front = orderGroup(local.filter(q => groupIds.has(q.id)), all, () => 0)
    if (!front.length) continue
    const rest = local.filter(q => !groupIds.has(q.id))
    const ranked = [...front, ...rest]
    let i = 0
    for (const [slot, q] of queue.entries()) if (q.project === marked.project) ordered[slot] = ranked[i++]!
  }
  return ordered
}
