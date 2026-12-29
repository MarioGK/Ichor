/**
 * The follower asks the Ichor that runs to leave before an automatic deployment. It stays while storage has not taken its
 * writes, because they exist only in its memory. The two talk over the channel between a process and its child: no key, no
 * address, and nothing but counts.
 */
import type { WriteDiagnostics } from "./write-queue.ts"

type Writes = Record<"public" | "private", WriteDiagnostics>
/** `until` names the question. A question read after that time is void, because the follower has stopped waiting for its answer. */
export type LeaveQuestion = { leave: number }
export type LeaveAnswer = { until: number; leaving: boolean; pending: number; oldestMs: number }

/** A write this young that has not failed is ordinary traffic, and is saved while Ichor shuts down. Waiting for none at all could last forever. */
const FRESH_MS = 2_000
export const canLeave = (writes: Writes) => [writes.public, writes.private].every(w =>
  !w.waiting && !w.recovering && !Object.keys(w.causes).length && w.oldestMs < FRESH_MS)

/** Deciding and leaving are one step, so no write can fail in between. */
export function hearLeave(writes: () => Writes, leave: () => void) {
  // Tests start Ichor with a channel of their own. What Ichor starts must not take itself for the one that is asked.
  const followed = process.env.ICHOR_FOLLOWED
  delete process.env.ICHOR_FOLLOWED
  if (!followed || !process.send) return
  let accepted = false
  process.on("message", (question: LeaveQuestion) => {
    const until = question?.leave
    if (!Number.isSafeInteger(until) || Date.now() >= until) return
    // Once draining, a repeat question is just a liveness and storage check.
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
