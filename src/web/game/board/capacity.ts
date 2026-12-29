import { WAIT_PLACE } from "../../../status/shared.ts"
import type { Quest } from "../../../types.ts"

const capacityReasons = new Set([
  "The servers are short of memory. It starts as soon as some is free.",
  "The God is waiting for room on beta.",
  "The servers are short of memory or disk. It is tested as soon as some is free.",
  "The own servers are short of memory or disk. It is tested as soon as some is free.",
  "All servers are full.",
])

export function capacityDelayed(q: Quest): boolean {
  if (q.state !== "planning" && q.state !== "working" && q.state !== "judging" && q.state !== "pushing") return false
  const w = q.wait
  if (w?.cause !== "room" || w.owner || w.rentWhy || !q.why) return false
  if (q.ended !== undefined || q.joined !== undefined || (q.waitSeq !== undefined && w.n !== q.waitSeq)) return false
  if (q.wants || (!q.anyway && q.behind?.length) || q.questions?.some(x => x.state === "open")) return false

  if (w.key === "place") return q.why === WAIT_PLACE
  return w.key === "server:full" && capacityReasons.has(q.why)
}
