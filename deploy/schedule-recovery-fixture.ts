import type { Routine, Schedule } from "../src/types.ts"

// Seed an empty owner store for each picture. Times below are São Paulo local time.
export function recoveryFixture(state: "waiting" | "queued" | "failed" | "success" | "independent") {
  const at = (hour: number, minute: number) => Date.UTC(2026, 11, 26, hour + 3, minute)
  const original = "Ichor was restarted before the agent began."
  const schedule: Schedule = {
    id: "threads", on: true, tz: "America/Sao_Paulo", from: at(0, 0),
    when: { days: [0, 1, 2, 3, 4, 5, 6], every: 360 },
    last: at(6, 3), said: `Failed: ${original}`, next: at(18, 0),
  }
  const threads = { kind: "threads", project: "" } as const
  const routines: Routine[] = [0, 3].map(minute => ({
    ...threads, id: `dec-26-${minute}`, state: "failed", at: at(6, minute), why: original,
  }))
  const slot = at(12, 0)
  for (const restartAttempt of [0, 1, 2]) {
    const minute = restartAttempt * 4
    routines.push({
      ...threads, id: `cut-${restartAttempt}`, state: "interrupted", slot, restartAttempt,
      at: at(12, minute), ended: at(12, minute + 1), retryAt: at(12, minute + 4),
      why: "Ichor restarted during this run.",
      ...(restartAttempt === 0 && { pendingThread: { server: "gamma", thread: "pending", title: "Quest 1" } }),
      ...(restartAttempt === 1 && { undoneAt: at(12, 6) }),
      ...(restartAttempt > 0 && {
        threads: [{ server: "gamma", thread: `settled-${restartAttempt}`, title: `Quest ${restartAttempt + 1}` }],
        changes: ["Cleared one finished thread."],
      }),
    })
  }
  if (state === "queued" || state === "independent") {
    const second = routines.at(-1)!
    second.state = "failed"
    second.why = "Could not reach gamma."
    delete second.retryAt
    schedule.last = second.at
    schedule.said = "Failed: Could not reach gamma."
  }
  if (state === "failed" || state === "success") {
    routines.push({
      ...threads, id: "exhausted", state: "failed", slot, restartAttempt: 3,
      at: at(12, 12), ended: at(12, 13), why: "Could not reach gamma.",
    })
  }
  if (state === "success") {
    routines.push({
      ...threads, id: "manual", state: "done", manual: true,
      at: at(12, 15), ended: at(12, 16), changes: ["Cleared two finished threads."],
    })
  }
  if (state === "independent") {
    routines.push({
      id: "learn-failed", project: "ichor", kind: "improve", state: "failed",
      at: at(8, 0), why: "Model timed out.",
    })
  }
  return { schedule, routines }
}

type MixedThreadRoutine = Routine & {
  resumes?: string
  threadProgress?: { root: string; completed: string[] }
}

/** Mixed cleanup history (>10 records) covering recovered, zero-attempt recovering,
 *  update pause, unresolved, exhausted failure, unrelated success, manual run and older Take back. */
export function mixedThreadHistoryFixture() {
  const base = Date.UTC(2026, 11, 27, 17, 0)
  const at = (minuteOffset: number) => base + minuteOffset * 60_000
  const schedule: Schedule = {
    id: "threads",
    on: true,
    tz: "UTC",
    from: at(-600),
    when: { days: [0, 1, 2, 3, 4, 5, 6], every: 30 },
    last: at(250),
    next: at(270),
  }
  const baseRun = { kind: "threads" as const, project: "" }
  const routines: MixedThreadRoutine[] = [
    // Oldest record (>10 deep) — interrupted with Take back eligible and pending uncertainty.
    {
      ...baseRun,
      id: "old-interrupted",
      state: "interrupted",
      slot: at(0),
      restartAttempt: 3,
      at: at(0),
      ended: at(2),
      why: "Paused for an Ichor update.",
      pendingThread: { server: "gamma", thread: "pend-old", title: "Old Pending Quest" },
      threads: [{ server: "gamma", thread: "old-th-14", title: "Older Quest 14" }],
      changes: ["Cleared one older finished thread."],
    },
    // Recovered chain via resumes + threadProgress.root.
    { ...baseRun, id: "dec-rec-0", state: "interrupted", slot: at(30), restartAttempt: 0, pausedForDeploy: true, at: at(30), ended: at(31), why: "Paused for an Ichor update." },
    { ...baseRun, id: "dec-rec-1", state: "interrupted", slot: at(30), restartAttempt: 1, pausedForDeploy: true, resumes: "dec-rec-0", threadProgress: { root: "dec-rec-0", completed: ["t-1"] }, at: at(35), ended: at(36), why: "Paused for an Ichor update." },
    { ...baseRun, id: "dec-rec-2", state: "interrupted", slot: at(30), restartAttempt: 2, pausedForDeploy: true, resumes: "dec-rec-1", threadProgress: { root: "dec-rec-0", completed: ["t-1", "t-2"] }, at: at(40), ended: at(41), why: "Paused for an Ichor update." },
    { ...baseRun, id: "dec-rec-done", state: "done", slot: at(30), resumes: "dec-rec-2", threadProgress: { root: "dec-rec-0", completed: ["t-1", "t-2", "t-3"] }, at: at(45), ended: at(48), changes: ["Settled 3 finished threads."] },
    // Exhausted failure chain in another slot (genuine failure must stay visible).
    { ...baseRun, id: "dec-fail-0", state: "interrupted", slot: at(60), restartAttempt: 0, at: at(60), ended: at(61), why: "Ichor restarted during this run." },
    { ...baseRun, id: "dec-fail-1", state: "failed", slot: at(60), restartAttempt: 1, resumes: "dec-fail-0", at: at(65), ended: at(66), why: "Could not reach delta." },
    { ...baseRun, id: "dec-fail-exhausted", state: "failed", slot: at(60), restartAttempt: 3, resumes: "dec-fail-1", at: at(70), ended: at(72), why: "Could not reach delta after retries." },
    // Unrelated successful slot + unrelated manual completion.
    { ...baseRun, id: "unrelated-slot-done", state: "done", slot: at(90), at: at(90), ended: at(92), changes: ["Settled 1 unrelated thread."] },
    { ...baseRun, id: "unrelated-manual-done", state: "done", manual: true, at: at(100), ended: at(101), changes: ["Manual check finished."] },
    // Update pause awaiting retry (never recovered by unrelated successes above).
    { ...baseRun, id: "upd-await-0", state: "interrupted", slot: at(120), restartAttempt: 0, pausedForDeploy: true, retryAt: at(125), at: at(120), ended: at(121), why: "Paused for an Ichor update." },
    // Second slot with active zero-attempt recovery.
    { ...baseRun, id: "dec-active-0", state: "interrupted", slot: at(150), restartAttempt: 0, pausedForDeploy: true, at: at(150), ended: at(151), why: "Paused for an Ichor update." },
    { ...baseRun, id: "dec-active-1", state: "interrupted", slot: at(150), restartAttempt: 0, pausedForDeploy: true, resumes: "dec-active-0", at: at(155), ended: at(156), why: "Paused for an Ichor update." },
    { ...baseRun, id: "dec-active-2", state: "interrupted", slot: at(150), restartAttempt: 0, pausedForDeploy: true, resumes: "dec-active-1", at: at(160), ended: at(161), why: "Paused for an Ichor update." },
    { ...baseRun, id: "dec-active-running", state: "running", slot: at(150), restartAttempt: 0, resumes: "dec-active-2", threadProgress: { root: "dec-active-0", completed: ["t-a"] }, at: at(165) },
  ]
  return { schedule, routines }
}
