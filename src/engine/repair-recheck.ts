/** Bounded, read-only second look at a protected repair whose sealed records are intact. */
import { get } from "../store.ts"
import type { Project } from "../types.ts"
import { inspectFailedRepair, inspectRepairRecords } from "./failed-repair.ts"
import { REFS_CHANGED } from "./failed-repair-wait.ts"
import { fresh, type Kept, type KeptTask } from "./kept.ts"
import { pickupHold } from "./parked-pickup.ts"

/** Pause before each look. Their number is the limit. Replaceable in tests. */
export const recheckTiming = { pauses: [0, 60_000, 5 * 60_000] }

const looks = new Map<string, { count: number; at: number }>()
const looking = new Set<string>()

/**
 * True only when the remote refs again match the sealed receipt exactly. It writes nothing and launches nothing:
 * the caller goes on to recoverProvider, which repeats every ownership, approval and race check on its own.
 */
export async function recheckProtectedRepair(p: Project, q: Kept, t: KeptTask): Promise<boolean> {
  const rec = t.providerRecovery, f = t.failedRepair
  if (!f || rec?.phase !== "blocked" || rec.stop || !rec.why.startsWith(REFS_CHANGED) ||
      (rec.retryAt ?? 0) > Date.now() || looking.has(t.id) || pickupHold(q, t) ||
      q.help?.mustAsk || q.help?.pending || q.questions?.some(x => x.state === "open")) return false
  const key = `${t.id} ${f.seal} ${rec.token}`
  const seen = looks.get(key) ?? { count: 0, at: 0 }
  const pause = recheckTiming.pauses[seen.count]
  if (pause === undefined || seen.at + pause > Date.now()) return false
  if (typeof inspectRepairRecords(p, q, t) !== "function") return false
  looks.set(key, { count: seen.count + 1, at: Date.now() })
  looking.add(t.id)
  try {
    const result = await inspectFailedRepair(p, q, t)
    const now = fresh(q)
    return result.state === "verified" && get("task", t.id) === t && get("project", p.id) === p &&
      now?.state === "working" && !now.resuming && now.starts === q.starts
  } finally {
    looking.delete(t.id)
  }
}
