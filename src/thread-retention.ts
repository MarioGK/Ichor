import { recoveryCandidates } from "./schedule-recovery.ts"
import { get } from "./store.ts"
import type { Routine } from "./types.ts"

/** Newest first. Keep settlement ownership on the original attempt, even after a partial Take back. */
export function threadEvidence(list: Routine[], limit: number) {
  const keep = new Set(list.slice(0, limit).map(r => r.id))
  for (const r of list) {
    if (r.state === "running" || r.pendingThread || r.routineLaunch || (r.state !== "undone" && r.threads?.length)) {
      keep.add(r.id)
      if (r.state === "running" && r.resumes) keep.add(r.resumes)
    }
  }
  // The scheduler dispatches only one wait at a time. Other eligible slots still own progress.
  for (const { id, source } of recoveryCandidates()) if (id === "threads") keep.add(source.id)

  const slots = new Set<number>()
  const current = get("schedule", "threads")?.slot
  if (current !== undefined && !list.slice(0, limit).some(r =>
    (r.state === "done" || r.state === "undone") && (r.slot ?? r.at) >= current)) slots.add(current)
  const success = list.find(r => r.state === "done" || r.state === "undone")
  let timed: Routine | undefined
  for (const r of list) {
    if (r.manual === false && (!timed || (r.slot ?? r.at) > (timed.slot ?? timed.at))) timed = r
  }
  for (const r of list) {
    if (!keep.has(r.id) || r.state === "done" || r.state === "undone") continue
    slots.add(r.slot ?? r.at)
    // Dropping the record that superseded a retained wait can resurrect it.
    if (success && success.at > r.at) keep.add(success.id)
    if (!r.manual && timed && (timed.slot ?? timed.at) > (r.slot ?? r.at)) keep.add(timed.id)
  }

  // Retain the slot outcome and both failures that close its retry budget, not every deploy pause.
  const latest = new Set<number>()
  const failures = new Map<number, number>()
  for (const r of list) {
    const slot = r.slot ?? r.at
    if (!slots.has(slot)) continue
    if (!latest.has(slot)) keep.add(r.id)
    latest.add(slot)
    const count = failures.get(slot) ?? 0
    if (r.state === "failed" && count < 2) {
      keep.add(r.id)
      failures.set(slot, count + 1)
    }
  }
  return keep
}
