/** A saved launch or unresolved timeout still owns its disk. Never wake a rental for this check. */
import type { Kept, KeptTask } from "./engine/kept.ts"
import { all, get, save } from "./store.ts"
import type { Project, Server } from "./types.ts"

const unfinished = (q?: Kept) => !!q && q.state !== "delivered" && q.state !== "stopped"
const needsBackup = (t: KeptTask) => t.state !== "done" && !!t.run?.ended && (t.why === "Not done in time." || t.parked?.verifyTerminal ||
  (t.state === "waiting" && t.role === "repair" && t.together && !t.tries && t.parked?.unsentRepair &&
    t.parked.thread === t.run.thread && t.parked.from === t.run.server && t.parked.branch === t.run.branch))

export function protectedDisk(id: string) {
  return (all("quest") as Kept[]).some(q => q.workerStart?.server === id && unfinished(q))
    || (all("task") as KeptTask[]).some(t => (t.workerStart?.server === id || (t.run?.server === id && needsBackup(t)))
      && unfinished(get("quest", t.quest)))
}

export function backupCandidates(s: Server) {
  if (!s.rented?.project) return []
  return (all("task") as KeptTask[]).flatMap(t => {
    const r = t.run
    if (r?.server !== s.id || !r.branch || !needsBackup(t) || !/^[\w:-]+$/.test(r.thread) || !/^ichor\/q\d+-\d+-[a-z0-9]+$/.test(r.branch)) return []
    const q = get("quest", t.quest)
    return q?.project === s.rented!.project && unfinished(q) ? [{ task: t.id, thread: r.thread, branch: r.branch }] : []
  })
}

export type Backup = { task: string; branch: string; thread: string; commit: string }

/** A successful Git upload can precede the final turn ending. Allow one
 * recheck inside the existing sleep deadline. Never wake the worker. */
export async function backupBeforeSleep<T extends { ok: boolean; copies?: Backup[] }>(
  s: Server, saveWork: () => Promise<T>, recheck: () => boolean,
) {
  const missing = (r: T) => backupCandidates(s).some(t =>
    !r.copies?.some(c => c.task === t.task && c.thread === t.thread && c.branch === t.branch))
  const first = await saveWork()
  if (!first.ok || !missing(first) || !recheck()) return first
  await Bun.sleep(2_000)
  const now = get("server", s.id)?.rented
  if (!recheck() || now?.state !== "awake" || now.instance !== s.rented?.instance ||
      now.made !== s.rented?.made || !missing(first)) return first
  return saveWork()
}

export function recordCopies(s: Server, copies: Backup[]) {
  const rental = get("server", s.id)?.rented
  if (!rental?.idle_since || rental.state !== "asleep" || rental.instance !== s.rented?.instance || rental.made !== s.rented.made) return
  for (const { task, thread, branch, commit } of copies) {
    const t = get("task", task) as KeptTask | undefined
    if (!t || !needsBackup(t) || t.run?.thread !== thread || t.run.branch !== branch || t.run.server !== s.id) continue
    save("task", { ...t, sleepCopy: { thread, branch, commit, server: s.id, made: rental.made, asleep: rental.idle_since } } as KeptTask)
  }
}

/** A failed sleep, a wake, or a different instance invalidates the receipt. */
export function sleepingCopy(p: Project, t: KeptTask) {
  const r = t.run, c = t.sleepCopy
  if (!r || !c || c.server !== r.server || c.branch !== r.branch || c.thread !== r.thread || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(c.commit)) return
  const rental = get("server", r.server)?.rented
  if (rental?.state === "asleep" && !rental.why && rental.project === p.id && rental.made === c.made && rental.idle_since === c.asleep) return c.commit
}
