import type { repairHistoryProbe } from "./repair-history-probe.ts"

/** A retry can share a builder's thread only after each turn has been
 * attributed to its recorded task. Read the provider's start in the same
 * snapshot as the thread, its pending work and its ordered run history. */
export function ownerTurnHistory(...args: Parameters<typeof repairHistoryProbe>) {
  const [{ env, P, stamp }, { id, check, record }, rows, , history] = args
  const thread = id(env.THREAD), count = Number(env.BUILDER_TURNS)
  const start = Number(env.START), end = Number(env.END), repair = Number(env.REPAIR), repaired = Number(env.REPAIRED)
  check([count, start, end, repair, repaired].every(Number.isSafeInteger) && count >= 2 &&
    history.length === count + 1 && start > 0 && start <= end && end <= repair && repair <= repaired)
  const payloads = rows<[string]>(`SELECT payload_json FROM ${P}runs WHERE thread_id=? ORDER BY ordinal`, thread)
  check(payloads.length === history.length)
  let previous = 0
  return history.map(([ordinal, run, status, requested, completed], i) => {
    const n = i + 1
    check(ordinal === n && run === `run:thread:${encodeURIComponent(thread)}:ordinal:${n}` &&
      (status === "completed" || (status === "cancelled" && n < count)))
    const asked = stamp(requested), done = stamp(completed)
    const data = record(payloads[i]![0])
    const began = data.startedAt == null ? undefined : stamp(data.startedAt)
    check(previous <= asked && asked <= done && (began === undefined || (asked <= began && began <= done)))
    for (const [key, value] of Object.entries({ threadId: thread, runId: run, ordinal, status, requestedAt: requested, completedAt: completed }))
      check(!(key in data) || data[key] === value)
    // tellRun records the time T3 acknowledged the send. Registration can
    // precede that receipt, but the provider must start within the repair.
    if (n <= count) check(start <= (n === 1 ? done : asked) && done <= end)
    else check(end <= asked && repair <= (began ?? asked) && done <= repaired)
    previous = done
    return [ordinal, run, status, requested, data.startedAt ?? null, completed]
  })
}
