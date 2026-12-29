/** Store recovery references before settling tasks. A crash must never leave a
 * delivered quest without those references or with a worker still running. */
import { isDeepStrictEqual } from "node:util"
import { reserveCheckouts, uncertainCheckout } from "../delivery-retention.ts"
import { confirmWrite, isUnsaved, save } from "../store.ts"
import type { Proof, Run } from "../types.ts"
import { handDeliveryHold } from "../worker-backup.ts"
import { tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { halt, over } from "./threads.ts"
import { taskWaits } from "./waits.ts"

export function finishRun(r: Run | undefined) {
  if (r && !r.ended) void halt(r)
  return r && (r.ended ? r : over(r))
}

const active = (pr: Proof) => pr.state === "runs" || pr.state === "waits"
export const stopProofs = (list?: Proof[]) => list?.map(pr => active(pr)
  ? { ...pr, state: "none" as const, why: "Not tried by Ichor: it was put live by hand." } : pr)

export const handChanged = () => new Error("This quest changed while it was being handed over.")

/** Re-read after each storage wait. If another writer removed a reservation
 * while we were waiting, never treat its replacement as proof of our save. */
export async function saveHandTasks(full: string, current: () => Kept) {
  const deadline = performance.now() + 15_000
  for (;;) {
    const q = current(), tasks = tasksOf(q) as KeptTask[]
    const uncertain = tasks.filter(t => uncertainCheckout(t) && !handDeliveryHold(q, t))
    const retained = reserveCheckouts(q, uncertain, tasks)
    if (retained) {
      const changed = !isDeepStrictEqual(retained, q.retainedCheckouts)
      if (changed || isUnsaved("quest", q.id)) {
        if (performance.now() >= deadline) throw handChanged()
        if (changed) save("quest", { ...q, retainedCheckouts: retained } as Kept)
        await confirmWrite("quest", q.id)
        const next = current()
        const all = reserveCheckouts(next, uncertain, tasks)
        if (!isDeepStrictEqual(all, next.retainedCheckouts)) throw handChanged()
        continue
      }
    }
    const pending: string[] = []
    for (const t of tasks) {
      const quiet = t.proofs?.some(active)
      if (t.state !== "done") {
        taskWaits.delete(t.id)
        const rental = handDeliveryHold(q, t)
        save("task", { ...t, ...(quiet && { proofs: stopProofs(t.proofs) }), ...(rental && { retainedRental: rental }),
          state: "done", why: undefined, commit: uncertain.includes(t) ? t.commit : full,
          summary: "Finished by hand, together with the rest.", run: finishRun(t.run), check: finishRun(t.check) })
      } else if (quiet) save("task", { ...t, proofs: stopProofs(t.proofs) })
      // A previous worker may already have marked the task done locally.
      if (isUnsaved("task", t.id)) pending.push(t.id)
    }
    await Promise.all(pending.map(id => confirmWrite("task", id)))
    const ids = new Set(tasks.map(t => t.id))
    return (now: Kept) => {
      const final = tasksOf(now)
      if (ids.size !== final.length || !isDeepStrictEqual(retained, now.retainedCheckouts) ||
          final.some(t => !ids.has(t.id) || t.state !== "done" || t.proofs?.some(active) || isUnsaved("task", t.id))) throw handChanged()
    }
  }
}
