import { digest, rentalIdentity } from "../failed-repair-backup.ts"
import { readRepair, repairAttempt, type RepairEvidence } from "../repair-evidence.ts"
import { captureWindow } from "../servers.ts"
import { confirmRepairWrites, get, save } from "../store.ts"
import type { Look } from "../t3.ts"
import type { Project, Run } from "../types.ts"
import { captureFailedRepair } from "./failed-repair.ts"
import { originOf } from "./legacy-start.ts"
import { tasksOf, type Kept, type KeptTask } from "./kept.ts"

const invalid = "The failed repair history or clean checkout could not be verified."
const exhausted = "All three reads of the failed repair evidence were interrupted."
const expired = "The original worker's evidence read window closed."
const changed = "The failed repair observation or original worker changed."

// Only the end stamp and a digest survive an interrupted read. The next poll
// must independently observe the same answer on the same authenticated turn.
export type CaptureReservation = RepairEvidence & { ended?: number; observation?: string; writer?: string; copy?: string }

export async function captureOutcome(p: Project, q: Kept, task: KeptTask, done: Run, look: Look, why: string,
  current: () => KeptTask | undefined) {
  const s = get("server", done.server)
  const prior = task.repairEvidence
  const old = prior?.stage === "capture" && prior.ended && prior.attempt === repairAttempt(task, { ...done, ended: prior.ended })
    ? prior : undefined
  if (!s?.rented && !old) return
  const r = old ? { ...done, ended: old.ended } : done
  const attempt = repairAttempt(task, r)
  const rental = s && rentalIdentity(s)
  const launch = task.run?.repairTurns?.[0]
  const owners = () => tasksOf(q).filter(x => x.id !== task.id &&
    (x.run?.thread === r.thread || x.run?.branch === r.branch))
  const peers = owners()
  const observation = digest([p.id, p.url, p.branch, q.id, q.at, q.n, q.starts, q.commit, q.wordsCut, q.words,
    task.brief, task.tries, task.branchRetry, task.run?.repairTurns, peers, s?.agent?.joined,
    look.runCount, look.updatedAt, look.text])
  let t = task
  const sameOwner = () => {
    const live = owners()
    return get("project", p.id) === p &&
      live.length === peers.length && live.every((owner, i) => owner === peers[i])
  }
  const same = () => current() === t && get("quest", q.id) === q && sameOwner()
  const awake = () => {
    const now = get("server", r.server)
    return now?.rented?.state === "awake" && !!now.rented.instance && now.rented.project === p.id &&
      !now.agent?.revoked && now.agent?.connected !== false &&
      rentalIdentity(now) === rental && now.agent?.joined === s?.agent?.joined
  }
  const canSettle = () => sameOwner() && awake()
  let reads = old && Number.isInteger(old.reads) && old.reads > 0 && old.reads <= 3 ? old.reads : 0
  const failure = (reason: string) => ({ task: t, run: r, canSettle, current: same, failedRepair: undefined,
    repairEvidence: { attempt, rental: old?.rental ?? rental!, stage: "capture", reads, reason } satisfies RepairEvidence })
  if (!same()) return
  if (prior && !old || launch && (!s || launch.rental !== rental || launch.origin !== originOf(s, p)) ||
      look.runCount !== (r.seenCount ?? 0) + 1) return failure(changed)
  if (old && (old.rental !== rental || old.observation !== observation || old.reason || !reads))
    return failure(changed)
  // Do not extend the worker lookup window on retry or restart.
  const deadline = r.ended! + 20_000
  const guard = () => {
    if (!same() || !awake() || Date.now() >= deadline) throw new Error(expired)
  }
  // A later transport loss must not allow a different checkout, terminal
  // projection or remote revision to replace one already observed.
  let reservation: CaptureReservation = { attempt, rental: old?.rental ?? rental!, stage: "capture",
    reads, ended: r.ended, observation, writer: old?.writer, copy: old?.copy }
  const persist = async () => {
    t = save("task", { ...t, repairEvidence: reservation } as KeptTask) as KeptTask
    return confirmRepairWrites(deadline - Date.now())
  }
  let unconfirmed = false
  const pin = async (field: "writer" | "copy", hash: string) => {
    guard()
    if (reservation[field]) return reservation[field] === hash ? t : undefined
    reservation = { ...reservation, [field]: hash }
    unconfirmed = true
    if (!await persist()) return
    unconfirmed = false
    guard()
    return t
  }
  while (reads < 3) {
    if (!awake() || Date.now() >= deadline) return failure(expired)
    reservation = { ...reservation, reads: ++reads }
    if (!await persist() || !same()) return
    if (!awake() || Date.now() >= deadline) return failure(expired)
    const result = await readRepair(() => captureWindow.run({ server: r.server, guard, until: deadline },
      () => captureFailedRepair(p, q, t, r, look.text, why, pin, look.updatedAt)))
    if (unconfirmed || !same() || !awake()) return
    if (Date.now() >= deadline) return failure(expired)
    if (result.value) return { task: t, run: r, canSettle, current: () => same() && awake(), failedRepair: result.value, repairEvidence: undefined }
    if (!result.transient) return failure(invalid)
  }
  return failure(exhausted)
}
