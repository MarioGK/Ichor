import { behindState, buildOnBlockers } from "../engine/builds-on.ts"
import { sameNums, type Kept } from "../engine/kept.ts"
import { all, get, save } from "../store.ts"
import type { Quest } from "../types.ts"

export function checkPrerequisites(q: Kept, original?: Quest): Kept | undefined {
  const h = q.help
  if (!h || h.state !== "waiting" || h.forIchor || h.repairKey || h.after === undefined ||
      !q.after?.includes(h.after) || q.part || q.small) return q
  if (!original || original.n !== h.after || original.project !== q.project || original.id === q.id) return
  const named = new Set(q.after)
  const seen = new Set<number>()
  for (const o of all("quest")) {
    if (o.project !== q.project || !named.has(o.n)) continue
    if (seen.has(o.n) || o.id === q.id) return
    seen.add(o.n)
  }
  if (seen.size !== named.size) return

  const open = buildOnBlockers(q)
  if (original.state !== "delivered" && original.state !== "stopped" && !open.includes(original)) {
    open.push(original)
    open.sort((a, b) => a.n - b.n)
  }
  const current = behindState(open)
  if (get("quest", q.id) !== q) return
  const changed = !q.behind || !sameNums(q.behind, current.behind) || !sameNums(q.behindStuck, current.behindStuck)
    || !sameNums(q.behindOwner, current.behindOwner) || !sameNums(q.behindStopped, current.behindStopped)
  const latest = changed ? save("quest", { ...q, ...current }) as Kept : q
  return current.behind.length ? undefined : latest
}
