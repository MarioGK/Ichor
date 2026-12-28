import { ETA_STEP_MS, type Forecast } from "../eta.ts"
import { forecastBlockers } from "../eta/forecast.ts"
import { ownerCondition } from "../eta/schedule.ts"
import type { Quest, Task } from "../types.ts"
import { eta } from "./eta.ts"
import type { EtaOpts, Usual } from "./shared.ts"

// ETA propagates unknown and upper-bound waits, but an owner's decision on
// another quest also makes the whole chain conditional.
function currentChain(q: Quest, f: Forecast, now: number, seen = new Set<string>()): boolean {
  if (seen.has(q.id)) return false
  seen.add(q.id)
  for (const n of new Set(forecastBlockers(q, f, now))) {
    if (!Number.isSafeInteger(n) || n <= 0 || q.behindOwner?.includes(n)
      || q.behindStopped?.includes(n) || q.behindStuck?.includes(n)) return false
    const matches = f.openQuests.filter(peer => peer.project === q.project && peer.n === n)
    const peer = matches[0]
    if (!peer || matches.length !== 1 || !peer.id || peer.small || peer.ended !== undefined
      || f.openQuests.some(other => other !== peer && other.id === peer.id)
      || f.openTasksByQuest.get(peer.id)?.some(task => task.quest !== peer.id)
      || !(peer.at <= now) || ownerCondition(peer) || peer.wait?.cause === "owner"
      || !currentChain(peer, f, now, new Set(seen))) return false
  }
  return true
}

export function deadlineForecast(
  q: Quest, tasks: Task[], usualMap: Usual, opts: EtaOpts,
): { forecastAt: number; dependencyN?: number } | undefined {
  const f = usualMap.forecast
  if (!q.deadline || !Number.isFinite(q.deadline.at) || !f || !q.project
    || (f.project !== undefined && f.project !== q.project) || q.wait?.owner || q.wait?.cause === "owner") return
  const issued = opts.now ?? Date.now()
  const now = Math.floor(issued / ETA_STEP_MS) * ETA_STEP_MS
  if (!Number.isFinite(now) || q.at > issued) return
  const options = { ...opts, now: issued }
  const estimate = eta(q, tasks, usualMap, options)
  if (!estimate?.known || estimate.atMostOnly || estimate.presentation?.start !== "shown"
    || !currentChain(q, f, now)) return

  const forecastAt = now + estimate.middle
  const result = { forecastAt }
  if (forecastAt <= q.deadline.at || !estimate.waitsFor) return result

  // Remove one logical edge everywhere it occurs. The peer and its running
  // tasks stay in the snapshot, so the same workers still have to free up.
  let dependencyN: number | undefined
  for (const n of new Set(forecastBlockers(q, f, now))) {
    const without = eta({
      ...q,
      behind: q.behind?.filter(other => other !== n),
      after: q.after?.filter(other => other !== n),
    }, tasks, usualMap, options)
    if (!without?.known || without.atMostOnly || without.presentation?.start !== "shown") return result
    if ((without.waitsFor ?? 0) >= estimate.waitsFor || now + without.middle > q.deadline.at) continue
    if (dependencyN !== undefined) return result
    dependencyN = n
  }
  return dependencyN === undefined ? result : { forecastAt, dependencyN }
}
