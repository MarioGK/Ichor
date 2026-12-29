/** A failed build belongs to the interrupted submission, never to another review
 * of the same tree. A pause, new join or repair ends that submission. */
import { readJoin, type Joined } from "../together.ts"
import type { Server } from "../types.ts"
import type { Kept } from "./kept.ts"

export function interruptedStarts(q: Kept, j: Joined, which: "first" | "latest" = "first") {
  const saved = q.trying
  if (!saved?.server || !q.commit || saved.commits !== `${q.n} ${q.commit}` ||
      q.commit !== j.head || q.state !== "judging" || q.wait?.owner || q.judge || q.turn?.with?.length ||
      q.provedCommit || q.reviewTask !== undefined || q.mainProofRetry || !q.proofs?.some(pr => pr.state === "runs")) return
  const was = readJoin(saved.join)
  if (!was || was.ref || was.head !== j.head || was.main !== j.main || was.tree !== j.tree) return
  const starts = new Map<string, number>()
  for (let i = (q.events?.length ?? 0) - 1; i >= 0; i--) {
    const event = q.events![i]!
    if (event.what === "on" || (event.what === "waits" && event.cause === "room")) continue
    if (event.what !== "step" || event.step !== "test") break
    // A prior failure must be newer than the first dispatch. A corrected
    // comparison can start much later on that worker and own a different lock.
    if (event.server && (which === "first" || !starts.has(event.server))) starts.set(event.server, event.at)
  }
  return starts
}

function attempt(on: Server, started: number | undefined, project: string) {
  if (!started || !Number.isSafeInteger(started) || started <= 0 || started > Date.now()) return
  const rental = on.rented
  if (rental && (!rental.instance || rental.state !== "awake" || rental.made > started ||
      (rental.project && rental.project !== project))) return
  return { server: on.id, instance: rental?.instance, started }
}

export function interruptedBuild(q: Kept, j: Joined, on?: Server) {
  if (on && q.trying?.server === on.id) return attempt(on, interruptedStarts(q, j)?.get(on.id), q.project)
}

/** A detached check can still own a lock after the scheduler changes workers.
 * Only consider recent rentals from this uninterrupted submission. */
export function earlierBuilds(q: Kept, j: Joined, lookup: (id: string) => Server | undefined) {
  const earlier: { on: Server; started: number }[] = []
  for (const [id, started] of interruptedStarts(q, j, "latest") ?? []) {
    const on = lookup(id)
    if (!on?.on || !on.rented || on.rented.project !== q.project || !attempt(on, started, q.project)) continue
    earlier.push({ on, started })
    if (earlier.length === 4) break
  }
  return earlier
}
