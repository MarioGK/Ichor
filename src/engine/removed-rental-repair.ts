/** A removed rental can leave one agent record spanning several completed
 * repairs. Its end may describe an intermediate turn. Require every receipt
 * in order before accepting that history in place of the final end time. */
import { sameGitObjectFormat } from "../git-object-format.ts"
import { get } from "../store.ts"
import { tasksOf, type Kept, type KeptTask } from "./kept.ts"

export function removedRentalHistory(q: Kept, t: KeptTask, owner: KeptTask, peers: KeptTask[]) {
  const r = t.run!, agents = q.agents?.filter(a => a.thread === r.thread), agent = agents?.[0]
  if (!t.parked?.unsentRepair || t.sleepCopy || !/^a37-[a-f0-9]{6}$/.test(r.server) || get("server", r.server) ||
      peers.length < 3 || peers.at(-1) !== owner || !agent || agents?.length !== 1 || agent.role !== "builder" ||
      agent.model !== r.model || agent.n !== peers[0]?.n || !peers.some(x => x.run?.ended === agent.ended)) return
  // borrowedFrom already checked done, server, thread, branch and the offer's owner.
  for (const [i, x] of peers.entries()) {
    const turn = x.run!, previous = peers[i - 1]
    if (x.role !== (i ? "repair" : "builder") || x.workerStart || turn.asked || turn.toolAsking || turn.turn ||
        turn.model !== r.model || !turn.seen || turn.seenCount !== i + 1 || turn.started > turn.ended! ||
        turn.started < (previous?.run?.ended ?? agent.started) || (previous && previous.n >= x.n) ||
        x.proved !== x.commit || !sameGitObjectFormat(x.commit, q.commit)) return
  }
  // A later builder can have advanced the old branch before the offer. Only
  // its exact proved tip is allowed, and Git must place it inside q.commit.
  const later = (tasksOf(q) as KeptTask[]).filter(x => x.n > owner.n && x.n < t.n && x.state === "done" && x.role === "builder" &&
    x.run?.ended && x.run.thread !== r.thread && x.run.branch && x.run.branch !== r.branch &&
    x.run.started >= owner.run!.ended! && x.run.started <= x.run.ended && x.run.ended <= r.ended! &&
    x.proved === x.commit && sameGitObjectFormat(x.commit, q.commit))
  return { peers, later }
}
