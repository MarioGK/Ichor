import { holdsBranch, uncertainCheckout } from "./delivery-retention.ts"
import type { Kept, KeptTask } from "./engine/kept.ts"
import { rentalIdentity, repairCandidates } from "./failed-repair-backup.ts"
import { all, get } from "./store.ts"
import type { Server } from "./types.ts"
import { protectedDisk } from "./worker-backup.ts"

export type Retire = { id: string; instance: string; made: number }

const unfinished = (q?: Kept) => !!q && q.state !== "delivered" && q.state !== "stopped"

function provenRepair(s: Server, t: KeptTask) {
  const f = t.failedRepair
  return !!f && f.rental === rentalIdentity(s) && !!f.asleep && f.asleep === s.rented?.idle_since &&
    !t.parked && !t.workerStart && !t.collisionRetry && !t.providerRecovery
}

export function retireHold(s: Server): string | undefined {
  if (s.rented?.why) return "Its last backup was not confirmed."
  if (protectedDisk(s.id)) return "It holds retained work, an unproven launch or an unfinished backup."
  return otherRetirementHold(s)
}

export function otherRetirementHold(s: Server): string | undefined {
  if (repairCandidates(s).some(t => !provenRepair(s, get("task", t.id) as KeptTask))) return "It holds a repair whose checkout was not proven."
  const tasks = all("task") as KeptTask[]
  if (tasks.some(t => (t.run?.server === s.id || t.parked?.from === s.id || t.workerStart?.server === s.id) &&
      unfinished(get("quest", t.quest) as Kept | undefined) && uncertainCheckout(t) && !provenRepair(s, t))) return "It holds parked or unproven work of an open quest."
  for (const q of all("quest") as Kept[]) {
    const held = q.retainedCheckouts
    if (!held) continue
    const threads = new Set(held.threads), branches = new Set(held.branches)
    const runs = [q.leader, ...q.agents ?? [], ...tasks.filter(t => t.quest === q.id).flatMap(t => [t.run, t.check])]
    if (runs.some(r => r?.server === s.id && (threads.has(r.thread) || holdsBranch(branches, r.branch)))) return "It holds a checkout that was kept at delivery."
  }
}
