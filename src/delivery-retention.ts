import type { Kept, KeptTask } from "./engine/kept.ts"

/** A reservation excludes work from cleanup. It never identifies a disk, author, turn or revision as verified. */
export type RetainedCheckouts = { threads: string[]; branches: string[]; titles: string[]; snapshots: string[] }

export function checkoutReservations(held?: RetainedCheckouts) {
  return { threads: new Set(held?.threads), branches: new Set(held?.branches),
    titles: new Set(held?.titles), snapshots: new Set(held?.snapshots) }
}

export function holdsBranch(branches: ReadonlySet<string> | undefined, value: unknown) {
  return typeof value === "string" && !!branches?.has(value.replace(/^refs\/heads\//, ""))
}

/** Only unfinished recovery attempts need a fallback when an exact rental receipt is unavailable. */
export function uncertainCheckout(t: KeptTask) {
  return t.state !== "done" && !!(t.parked || t.workerStart || t.collisionRetry || t.providerRecovery || t.repairEvidence ||
    t.failedRepair || t.workerRepairs?.pickup || t.run?.ended && (t.role === "repair" || t.retryMerge || t.retryRun ||
      t.retryProof || t.why === "Not done in time."))
}

/** Take the exclusion list before hand delivery marks tasks done. A failed repair can borrow
 * an earlier task's branch and lose both its server and its parked record. Keep only recorded identities. */
export function reserveCheckouts(q: Kept, pending: readonly KeptTask[], tasks: readonly KeptTask[]): RetainedCheckouts | undefined {
  const { threads, branches, titles, snapshots } = checkoutReservations(q.retainedCheckouts)
  const branch = (value?: string, base = false) => {
    const name = value?.replace(/^(?:refs\/heads\/|origin\/)/, "")
    if (!name || /[\0\r\n]/.test(name) || !(name === "ichor/q" + q.n || name.startsWith("ichor/q" + q.n + "-"))) return
    branches.add(name)
    if (!base && !name.endsWith("-parked")) branches.add(name + "-parked")
  }
  for (const t of pending) {
    for (const r of [t.run, t.parked, t.providerRecovery, t.sleepCopy]) {
      if (r?.thread) threads.add(r.thread)
      branch(r?.branch)
    }
    for (const x of [t.workerStart, t.collisionRetry?.original]) if (x) {
      if (x.title) titles.add(x.title)
      branch(x.branch)
      branch(x.base, true)
    }
    for (const sha of [t.parked?.snapshot, t.providerRecovery?.saved]) {
      if (sha && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) snapshots.add(sha)
    }
  }
  if (!threads.size && !branches.size && !titles.size && !snapshots.size) return
  // The original author and a later repair can have different thread ids.
  for (const r of [...q.agents ?? [], ...tasks.flatMap(t => [t.run, t.check, t.parked, t.sleepCopy, t.providerRecovery]),
    ...(q.lostTasks ?? []).flatMap(t => [t.run, t.check])]) {
    if (r?.thread && holdsBranch(branches, r.branch)) threads.add(r.thread)
  }
  return { threads: [...threads], branches: [...branches], titles: [...titles], snapshots: [...snapshots] }
}
