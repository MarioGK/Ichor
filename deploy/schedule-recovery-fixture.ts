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
