import { isDeepStrictEqual } from "node:util"
import { sameGitObjectFormat } from "../git-object-format.ts"
import type { Kept, KeptTask } from "./kept.ts"

type Receipt = NonNullable<KeptTask["handoffs"]>[number]

/** Only for the competing-claims projection. A timeout rewrites the end time
 * on the retry, but the replan archive and completed agent keep the original.
 * The recorded writer still needs live inventory, terminal and Git checks. */
export function competingLostTasks(q: Kept, t: KeptTask, receipt?: Receipt) {
  const lost = q.lostTasks, r = t.run, park = t.parked, claim = t.providerRecovery
  if (!lost?.length || !q.replanned || q.state !== "working" || q.resuming || q.behind?.length ||
      q.workerStart || q.wait?.owner || q.wait?.cause === "owner" || t.quest !== q.id ||
      (t.role ?? "builder") !== "builder" || t.check || t.retryRun || t.workerStart ||
      t.failedRepair || t.repairEvidence || t.retainedRental || t.collisionRetry ||
      !r?.server || !r.thread || !r.model || !r.branch || r.toolAsking || r.asked?.state === "sending" || r.turn ||
      !new RegExp(`^ichor/q${q.n}-${t.n}-[a-z0-9]+$`).test(r.branch) ||
      q.threads?.filter(id => id === r.thread).length !== 1 ||
      park?.unsentRepair || park?.siblingMerge || park?.ownedMerge ||
      (claim && (claim.stop || claim.thread !== r.thread || claim.started !== r.started ||
        claim.server !== r.server || claim.branch !== r.branch))) return lost

  const source = receipt ?? r
  const matches = lost.filter(l => l.n === t.n || [l.run, l.check].some(x => x && (x.thread === source.thread || x.branch === source.branch)))
  const entry = matches[0], old = entry?.run
  if (matches.length !== 1 || entry?.n !== t.n || entry.check || !old?.ended || entry.model !== old.model ||
      ![old.started, old.ended, r.started].every(Number.isSafeInteger) || old.started <= 0 || old.ended < old.started ||
      old.thread !== source.thread || old.branch !== source.branch || old.server !== source.server ||
      old.started !== source.started || old.turn || old.toolAsking || old.asked?.state === "sending") return lost

  if (receipt) {
    // A later retry already picked this attempt up. Only its unique receipt
    // and the same live, clean, remotely saved commit can stand for that copy.
    if ((t.state !== "running" && t.state !== "waiting") || receipt.thread === r.thread || receipt.branch === r.branch ||
        r.started < old.ended || !old.model || old.repo !== r.repo ||
        !sameGitObjectFormat(receipt.commit) || /^0+$/.test(receipt.commit) ||
        q.threads?.filter(id => id === old.thread).length !== 1 ||
        t.handoffs?.filter(h => h.thread === old.thread || h.branch === old.branch).length !== 1 ||
        !t.handoffs.includes(receipt)) return lost
  } else if (t.state !== "waiting" || t.tries !== 0 || (claim && claim.attempts !== 0) ||
      !r.ended || !Number.isSafeInteger(r.ended) || r.ended < old.ended || !isDeepStrictEqual({ ...old, ended: r.ended }, r) ||
      !park?.verifyTerminal || park.thread !== r.thread || park.from !== r.server || park.branch !== r.branch) return lost

  const agents = q.agents?.filter(a => a.thread === old.thread || a.branch === old.branch)
  const agent = agents?.[0]
  if (agents?.length !== 1 || !agent || agent.state !== "done" || agent.n !== t.n || agent.role !== "builder" ||
      agent.thread !== old.thread || agent.branch !== old.branch || agent.server !== old.server || agent.repo !== old.repo ||
      agent.model !== old.model || agent.started !== old.started || agent.ended !== old.ended) return lost
  return lost.filter(l => l !== entry)
}
