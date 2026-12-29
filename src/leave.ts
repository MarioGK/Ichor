import type { WriteDiagnostics } from "./write-queue.ts"

type Writes = Record<"public" | "private", WriteDiagnostics>
export type LeaveQuestion = { leave: number }
export type LeaveAnswer = { until: number; leaving: boolean; pending: number; oldestMs: number }

const FRESH_MS = 2_000
export const canLeave = (writes: Writes) => [writes.public, writes.private].every(w =>
  !w.waiting && !w.recovering && !Object.keys(w.causes).length && w.oldestMs < FRESH_MS)

export function hearLeave(writes: () => Writes, leave: () => void) {
  const followed = process.env.ICHOR_FOLLOWED
  delete process.env.ICHOR_FOLLOWED
  if (!followed || !process.send) return
  let accepted = false
  process.on("message", (question: LeaveQuestion) => {
    const until = question?.leave
    if (!Number.isSafeInteger(until) || Date.now() >= until) return
    const now = writes(), leaving = accepted || canLeave(now)
    process.send!({ until, leaving, pending: now.public.pending + now.private.pending,
      oldestMs: Math.max(now.public.oldestMs, now.private.oldestMs) } satisfies LeaveAnswer)
    if (leaving && !accepted) {
      accepted = true
      leave()
    }
  })
  process.send({ canLeave: true })
}
