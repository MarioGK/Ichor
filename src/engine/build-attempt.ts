/** A failed build belongs to the interrupted submission, never to another review
 * of the same tree. A pause, new join or repair ends that submission. */
import { readJoin, type Joined } from "../together.ts"
import type { Server } from "../types.ts"
import type { Kept } from "./kept.ts"

export function interruptedBuild(q: Kept, j: Joined, on?: Server) {
  const saved = q.trying
  if (!saved || !on || !q.commit || saved.server !== on.id || saved.commits !== `${q.n} ${q.commit}` ||
      q.commit !== j.head || q.state !== "judging" || q.wait?.owner || q.judge || q.turn?.with?.length ||
      q.provedCommit || q.reviewTask !== undefined || q.mainProofRetry || !q.proofs?.some(pr => pr.state === "runs")) return
  const was = readJoin(saved.join)
  if (!was || was.ref || was.head !== j.head || was.main !== j.main || was.tree !== j.tree) return
  let started: number | undefined
  for (let i = (q.events?.length ?? 0) - 1; i >= 0; i--) {
    const event = q.events![i]!
    if (event.what === "on" || (event.what === "waits" && event.cause === "room")) continue
    if (event.what !== "step" || event.step !== "test") break
    if (event.server === on.id) started = event.at
  }
  if (!started || !Number.isSafeInteger(started) || started <= 0 || started > Date.now()) return
  const rental = on.rented
  if (rental && (!rental.instance || rental.state !== "awake" || rental.made > started ||
      (rental.project && rental.project !== q.project))) return
  return { server: on.id, instance: rental?.instance, started }
}
