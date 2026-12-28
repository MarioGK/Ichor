/** A lost launch reply may hide a writer. Only an initial read-only scout
 * can be retried once after two independent, complete absence checks. */
import { gitRead } from "../git.ts"
import { ORIGIN, relayUrl } from "../park.ts"
import { allowed, run } from "../servers.ts"
import { get, taskForQuest } from "../store.ts"
import { titles } from "../t3.ts"
import type { Project, Server } from "../types.ts"
import { branchOf, hash, type Kept, type KeptTask } from "./kept.ts"
import { originOf } from "./legacy-start.ts"
import { scoutProbe } from "./scout-probe.ts"
import type { WorkerStart } from "./worker-start.ts"

const sightings = new WeakMap<WorkerStart, { at: number; proof?: string }>()
export function interruptScoutCheck(x: WorkerStart) { sightings.delete(x) }

export async function missingScout(p: Project, q: Kept, t: KeptTask, s: Server, x: WorkerStart, current: () => boolean) {
  if (!x.token || !/^[a-f0-9]{24}$/.test(x.token)) return false
  const at = parseInt(x.token.slice(0, 12), 16)
  const age = Date.now() - at
  const base = branchOf(q)
  const valid = () => {
    const host = get("server", s.id), project = get("project", p.id)
    return current() && taskForQuest(q.id, t.id) === t && !!host && !!project && allowed(project, host) &&
      host.on && host.load?.online && host.agent?.connected && !host.agent.revoked && host.agent.joined <= at &&
      (!host.rented || (host.rented.state === "awake" && !host.rented.drain))
  }
  if (x.phase !== "submit" || x.origin !== originOf(s, p) ||
      age < 600_000 || age > 23 * 3600_000 || at < q.at || t.role !== "scout" || t.tries !== 0 ||
      t.files?.length || t.run || t.parked || t.commit || t.check || t.workerRepairs || t.providerRecovery ||
      t.retryRun || t.retryMerge || t.retryProof || t.branchRetry || t.merge || t.sleepCopy || t.retainedRental ||
      q.small || x.title !== titles.party(q, t) || x.base !== "origin/" + base ||
      x.branch !== base + "-" + t.n + "-" + hash((q.starts ?? 0) + " ").slice(0, 5) || !valid()) {
    interruptScoutCheck(x)
    return false
  }

  // Throttle expensive probes. Evidence is scoped to this exact stored object,
  // expires quickly and is discarded after any inconclusive read or restart.
  const previous = sightings.get(x)
  if (previous && Date.now() - previous.at < (previous.proof ? 15_000 : 60_000)) return false
  sightings.set(x, { at: Date.now() })
  const remote = await gitRead(p, `${ORIGIN}
origin_ok
refs=$(git ls-remote --refs origin "refs/heads/$TARGET" "refs/heads/$TARGET-parked")
[ -z "$refs" ] && echo @absent`, { TARGET: x.branch, URL: p.url, RELAY: "" }).catch(() => undefined)
  if (!remote?.ok || !remote.ready || remote.out.trim() !== "@absent" || !valid()) return false
  const evidence = await run(s, scoutProbe, { ID: p.id, URL: p.url, RELAY: relayUrl(s, p.id, p.url),
    TITLE: x.title, TARGET: x.branch, SINCE: new Date(at - 60_000).toISOString() }, "", 60_000).catch(() => undefined)
  if (!evidence?.ok || evidence.lost || !valid()) return false
  const proof = evidence.out.trim()
  if (!/^@unclaimed [a-f0-9]{64}$/.test(proof)) return false
  if (previous?.proof === proof && Date.now() - previous.at <= 180_000) {
    interruptScoutCheck(x)
    return true
  }
  sightings.set(x, { at: Date.now(), proof })
  return false
}
