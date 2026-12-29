/** Pure recovery-hold recognition and owner projection contract shared between server and browser. */

export type TaskRecoveryHoldKind = "siblingMerge" | "parked" | "provider" | "launch"

/** Owner-only projection describing a task held for owner recovery review. Never stored or sent to members. */
export type TaskRecoveryHold = {
  kind: TaskRecoveryHoldKind
  attempts: number
  maxAttempts: number
  reason: string
  /** Whether the detached repair had zero tries, no recorded start and no pending launch. */
  zeroStart?: boolean
  /** Original branch kept protected for audit. */
  branch?: string
  /** Whether a durable siblingMerge / failed-repair receipt is preserved. */
  hasReceipt?: boolean
  /** Missing machine evidence. Shown as a record in quest details, never as a decision. */
  technical?: boolean
}

export const REPAIR_RETIREMENT = "Waiting for confirmed sleep and removal of the original repair server."
export const REPAIR_READ = "Waiting to verify the saved repair revision."
export const protectedRepair = (why?: string) => /^Q\d+ task \d+ repair protected\./i.test(why ?? "")

/** Evidence only a machine can supply. No answer from the owner could resolve it, so it never asks. */
const TECHNICAL_HOLD = /^Q\d+ task \d+ repair protected\.|Missing the exact failed turn and final clean checkout receipt|request a read-only ownership review/i
export const isTechnicalHold = (why?: string) => TECHNICAL_HOLD.test(why ?? "")
export const TECHNICAL_WAIT_KEY = "repair:protected"

export const RECOVERY_REVIEW_WAIT = /^Q\d+ task \d+ repair protected\.|used all three attempts at automatic recovery|Automatic recovery stopped after three attempts|Automatic recovery stopped after repeated launch checks|Missing the exact failed turn and final clean checkout receipt|Keep the branch protected for recovery review|Review the launch and cancellation records/i

export function isRecoveryReviewWait(why?: string): boolean {
  return !!why && RECOVERY_REVIEW_WAIT.test(why)
}

/** Marks a hold as technical by its own reason, or because the quest waits on this very repair. */
export function markTechnical(hold: TaskRecoveryHold | undefined, questWhy: string | undefined, n: number): TaskRecoveryHold | undefined {
  if (!hold || !(isTechnicalHold(hold.reason) || (isTechnicalHold(questWhy) && recoveryTaskNumber(questWhy) === n))) return hold
  return { ...hold, technical: true }
}

/** What people read for a technical hold. The full reason stays in the task's details. */
export function technicalHoldLine(why?: string): string {
  const n = recoveryTaskNumber(why)
  return `${n ? `Task ${n}` : "A repair"} is on hold with its saved work kept.`
}

/** Extract the task number named in a recovery hold wait (e.g. "Q124 task 7 used all three..."). */
export function recoveryTaskNumber(why?: string): number | undefined {
  if (!why) return undefined
  const m = /\bQ\d+\s+task\s+(\d+)\b/i.exec(why) ?? /\btask\s+(\d+)\b/i.exec(why)
  if (!m) return undefined
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}
