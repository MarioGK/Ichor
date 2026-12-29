/** A saved launch or unresolved timeout still owns its disk. Never wake a rental for this check. */
import type { Kept, KeptTask } from "./engine/kept.ts"
import { checkoutReservations } from "./delivery-retention.ts"
import { all, get, save } from "./store.ts"
import type { Project, Quest, Server } from "./types.ts"

const unfinished = (q?: Kept) => !!q && q.state !== "delivered" && q.state !== "stopped"
const needsBackup = (t: KeptTask) => t.state !== "done" && !!t.run?.ended && (t.why === "Not done in time." || t.parked?.verifyTerminal ||
  (t.state === "waiting" && t.role === "repair" && t.together && !t.tries && t.parked?.unsentRepair &&
    t.parked.thread === t.run.thread && t.parked.from === t.run.server && t.parked.branch === t.run.branch))

/** Only hand delivery can create this hold. The prior writer and a possible
 * second launch are independent, even when their T3 titles match. */
export function handDeliveryHold(q: Quest, t: KeptTask) {
  const r = t.run, old = t.parked, launch = t.workerStart
  if (!r?.ended || !r.thread || !r.branch || old?.thread !== r.thread || old.branch !== r.branch ||
      !r.branch.startsWith(`ichor/q${q.n}-${t.n}-`) || (old.from && old.from !== r.server) ||
      !(old.verifyTerminal || launch?.server === r.server)) return
  const rental = get("server", r.server)?.rented
  if (!rental?.instance || rental.project !== q.project || rental.made > r.started) return
  return { instance: rental.instance, made: rental.made }
}

export function retainedOn(t: KeptTask, s: Server) {
  const held = t.retainedRental
  return !!held && t.state === "done" && t.run?.server === s.id && held.instance === s.rented?.instance &&
    held.made === s.rented.made && t.parked?.thread === t.run.thread && t.parked?.branch === t.run.branch &&
    get("quest", t.quest)?.project === s.rented.project
}

export function holdsRental(s: Server) {
  return (all("task") as KeptTask[]).some(t => retainedOn(t, s))
}

export function retainedWork(q: Kept) {
  const { branches, threads, titles, snapshots } = checkoutReservations(q.retainedCheckouts)
  for (const t of all("task") as KeptTask[]) {
    if (t.quest !== q.id || !t.retainedRental || !t.parked) continue
    threads.add(t.parked.thread)
    const x = t.workerStart
    if (x) {
      titles.add(x.title)
      if (x.base.startsWith("origin/")) branches.add(x.base.slice(7))
    }
    for (const b of [t.parked.branch, x?.branch]) if (b) {
      branches.add(b)
      branches.add(b + "-parked")
    }
  }
  for (const a of q.agents ?? []) if (a.branch && branches.has(a.branch)) threads.add(a.thread)
  return { branches, threads, titles, snapshots }
}

export function protectedDisk(id: string) {
  const s = get("server", id)
  if (s?.rented && holdsRental(s)) return true
  return (all("quest") as Kept[]).some(q => q.workerStart?.server === id && unfinished(q))
    || (all("task") as KeptTask[]).some(t => (t.workerStart?.server === id || (t.run?.server === id && needsBackup(t)))
      && unfinished(get("quest", t.quest)))
}

export function backupCandidates(s: Server) {
  if (!s.rented?.project) return []
  return (all("task") as KeptTask[]).flatMap(t => {
    const r = t.run
    const held = retainedOn(t, s)
    if (r?.server !== s.id || !r.branch || (!held && !needsBackup(t)) || !/^[\w:-]+$/.test(r.thread) || !/^ichor\/q\d+-\d+-[a-z0-9]+$/.test(r.branch)) return []
    const q = get("quest", t.quest)
    return q?.project === s.rented!.project && (held || unfinished(q)) ? [{ task: t.id, thread: r.thread, branch: r.branch, ...(held && { held: true, launch: t.workerStart?.branch }) }] : []
  })
}

export type Backup = { task: string; branch: string; thread: string; commit: string; clean?: boolean }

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
  for (const { task, thread, branch, commit, clean } of copies) {
    const t = get("task", task) as KeptTask | undefined
    if (!t || t.run?.thread !== thread || t.run.branch !== branch || t.run.server !== s.id) continue
    if (retainedOn(t, s)) {
      // A clean terminal copy of the exact delivered commit cannot contain
      // unpublished edits. An uncertain second start still owns this disk.
      const q = get("quest", t.quest)
      if (t.workerStart || !clean || rental.why || q?.state !== "delivered" ||
          q.commit !== commit || t.commit !== commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) continue
      save("task", { ...t, retainedRental: undefined, parked: undefined,
        sleepCopy: { thread, branch, commit, server: s.id, made: rental.made, asleep: rental.idle_since } } as KeptTask)
      continue
    }
    if (!needsBackup(t)) continue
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
