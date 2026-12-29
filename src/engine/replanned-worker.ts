import { isDeepStrictEqual } from "node:util"
import type { Kept, KeptTask } from "./kept.ts"

/** Only for the competing-claims projection. A timeout rewrites the end time
 * on the retry, but the replan archive and completed agent keep the original.
 * The recorded writer still needs live inventory, terminal and Git checks. */
export function competingLostTasks(q: Kept, t: KeptTask) {
  const lost = q.lostTasks, r = t.run, park = t.parked, claim = t.providerRecovery
  if (!lost?.length || !q.replanned || q.state !== "working" || q.resuming || q.behind?.length ||
      q.workerStart || q.wait?.owner || q.wait?.cause === "owner" || t.quest !== q.id || t.state !== "waiting" ||
      (t.role ?? "builder") !== "builder" || t.tries !== 0 || t.check || t.retryRun || t.workerStart ||
      t.failedRepair || t.repairEvidence || t.retainedRental || t.collisionRetry ||
      !r?.ended || !r.server || !r.thread || !r.model || !r.branch || r.toolAsking || r.asked?.state === "sending" || r.turn ||
      !new RegExp(`^ichor/q${q.n}-${t.n}-[a-z0-9]+$`).test(r.branch) ||
      q.threads?.filter(id => id === r.thread).length !== 1 ||
      !park?.verifyTerminal || park.thread !== r.thread || park.from !== r.server || park.branch !== r.branch ||
      park.unsentRepair || park.siblingMerge || park.ownedMerge ||
      (claim && (claim.stop || claim.attempts !== 0 || claim.thread !== r.thread || claim.started !== r.started ||
        claim.server !== r.server || claim.branch !== r.branch))) return lost

  const matches = lost.filter(l => l.n === t.n || [l.run, l.check].some(x => x && (x.thread === r.thread || x.branch === r.branch)))
  const entry = matches[0], old = entry?.run
  if (matches.length !== 1 || entry?.n !== t.n || entry.check || entry.model !== r.model || !old?.ended ||
      ![r.started, old.ended, r.ended].every(Number.isSafeInteger) || r.started <= 0 || old.ended < r.started ||
      r.ended < old.ended || !isDeepStrictEqual({ ...old, ended: r.ended }, r)) return lost

  const agents = q.agents?.filter(a => a.thread === r.thread || a.branch === r.branch)
  const agent = agents?.[0]
  if (agents?.length !== 1 || !agent || agent.state !== "done" || agent.n !== t.n || agent.role !== "builder" ||
      agent.thread !== r.thread || agent.branch !== r.branch || agent.server !== r.server || agent.repo !== r.repo ||
      agent.model !== r.model || agent.started !== r.started || agent.ended !== old.ended) return lost
  return lost.filter(l => l !== entry)
}
